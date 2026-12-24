import { describe, expect, it } from "bun:test";
import type { CodexSessionState } from "@/engine/providers/codex/transport/state.ts";
import { buildWsFrameRouter } from "../ws-router.ts";

function turnStatesLearnedFrom(frame: object): string[] {
  const learned: string[] = [];
  const handleFrame = buildWsFrameRouter({
    queue: [],
    drain: () => {},
    setSawTerminal: () => {},
    setClosed: () => {},
    onTurnState: (value) => learned.push(value),
    session: {} as CodexSessionState,
    prewarmIds: new Set(),
  });
  handleFrame(Buffer.from(JSON.stringify(frame)));
  return learned;
}

describe("ws frame router turn state", () => {
  it("takes the turn's routing token from response.metadata headers", () => {
    expect(
      turnStatesLearnedFrom({
        type: "response.metadata",
        headers: { "x-codex-turn-state": "routing-token" },
      }),
    ).toEqual(["routing-token"]);
  });

  it("does not take the token that codex.response.metadata carries", () => {
    expect(
      turnStatesLearnedFrom({
        type: "codex.response.metadata",
        headers: { "x-codex-turn-state": "routing-token", "x-models-etag": 'W/"etag"' },
      }),
    ).toEqual([]);
  });
});
