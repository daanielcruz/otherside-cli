import { describe, expect, it } from "bun:test";
import {
  defaultQuorumSeats,
  QUORUM_ROLES,
  QUORUM_SIZES,
  type QuorumRequest,
  quorumRequestError,
  seatsSharingChairModel,
} from "@/engine/background/workflows/bundled/quorum-seats.ts";
import type { AvailableProviderModels } from "@/engine/model/facts/available-models.ts";

const LISTING: AvailableProviderModels[] = [
  {
    provider: "anthropic",
    models: [
      { id: "opus", display: "Opus" },
      { id: "sonnet", display: "Sonnet" },
    ],
  },
  { provider: "codex", models: [{ id: "astra", display: "Astra" }] },
  {
    provider: "zai",
    models: [
      { id: "glm-heavy", display: "Heavy", onDemand: true },
      { id: "glm-main", display: "Main" },
    ],
  },
];

describe("quorum seats", () => {
  it("gives every size its own roles, the chair last when there is one", () => {
    expect(QUORUM_SIZES).toEqual([2, 3, 4, 5]);
    expect(QUORUM_ROLES[2]).toEqual(["proponent-a", "critic"]);
    expect(QUORUM_ROLES[3]).toEqual(["proponent-a", "proponent-b", "chair"]);
    expect(QUORUM_ROLES[4]).toEqual(["proponent-a", "proponent-b", "skeptic", "chair"]);
    expect(QUORUM_ROLES[5]).toEqual(["proponent-a", "proponent-b", "skeptic", "verifier", "chair"]);
  });

  it("spreads the debating seats across providers and keeps the chair off them", () => {
    expect(defaultQuorumSeats(3, LISTING)).toEqual([
      { role: "proponent-a", provider: "anthropic", model: "opus" },
      { role: "proponent-b", provider: "codex", model: "astra" },
      { role: "chair", provider: "zai", model: "glm-main" },
    ]);
  });

  it("cycles providers when seats outnumber them, offering a provider's next model", () => {
    const seats = defaultQuorumSeats(5, LISTING);
    expect(seats.map((seat) => `${seat.role}=${seat.provider}/${seat.model}`)).toEqual([
      "proponent-a=anthropic/opus",
      "proponent-b=codex/astra",
      "skeptic=zai/glm-main",
      "verifier=anthropic/sonnet",
      "chair=anthropic/opus",
    ]);
    expect(seatsSharingChairModel(seats).map((seat) => seat.role)).toEqual(["proponent-a"]);
  });

  it("fills every seat from a single provider", () => {
    const one: AvailableProviderModels[] = [
      { provider: "codex", models: [{ id: "astra", display: "Astra" }] },
    ];
    expect(defaultQuorumSeats(2, one)).toEqual([
      { role: "proponent-a", provider: "codex", model: "astra" },
      { role: "critic", provider: "codex", model: "astra" },
    ]);
    expect(defaultQuorumSeats(4, [])).toEqual([]);
  });

  it("accepts only a request whose seats match its size, in order", () => {
    const seats = defaultQuorumSeats(3, LISTING);
    const valid: QuorumRequest = { prompt: "Which cache?", size: 3, seats };
    expect(quorumRequestError(valid)).toBeNull();
    expect(quorumRequestError({ ...valid, prompt: "  " })).toBe("The quorum needs a question.");
    expect(quorumRequestError({ ...valid, seats: seats.slice(0, 2) })).toBe(
      "A quorum of 3 needs 3 seats.",
    );
    expect(quorumRequestError({ ...valid, seats: [...seats].reverse() })).toBe(
      "Seat 1 must be Proponent A.",
    );
  });
});
