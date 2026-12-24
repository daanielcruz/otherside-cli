import { describe, expect, test } from "bun:test";
import { selectEarlierWritten } from "@/engine/providers/anthropic/conversation/earlier-written.ts";
import type { SpokenHistoryLine } from "@/engine/voice/conversation-history.ts";

const WITH_TALK = { limit: 50, takesTalk: true };

function texts(history: SpokenHistoryLine[], selection = WITH_TALK): string[] {
  return selectEarlierWritten(history, selection).map((entry) => entry.text);
}

describe("the earlier history a call is told when it opens", () => {
  test("names the voice's lines by voice and the user's spoken lines as spoken", () => {
    const selected = selectEarlierWritten(
      [
        { speaker: "user", text: "Said by the user", spoken: true },
        { speaker: "model", text: "Said by the voice", spoken: true },
        { speaker: "model", text: "Written by the session" },
      ],
      WITH_TALK,
    );

    expect(selected.map(({ by, spoken }) => ({ by, spoken }))).toEqual([
      { by: "user", spoken: true },
      { by: "voice", spoken: false },
      { by: "agent", spoken: false },
    ]);
  });

  test("leaves talk out for a call that does not take it", () => {
    const history: SpokenHistoryLine[] = [
      { speaker: "user", text: "Typed" },
      { speaker: "model", text: "Said", spoken: true },
    ];

    expect(texts(history, { limit: 50, takesTalk: false })).toEqual(["Typed"]);
  });

  test("leaves out what a call handed over and what came before the last compaction", () => {
    const history: SpokenHistoryLine[] = [
      { speaker: "user", text: "Compacted", beforeCompaction: true },
      { speaker: "user", text: "Handed over", handedOver: true },
      { speaker: "model", text: "Its answer", handedOver: true },
      { speaker: "user", text: "Typed" },
    ];

    expect(texts(history)).toEqual(["Typed"]);
  });

  test("links a written answer to the typed request before it, never to a spoken line", () => {
    const selected = selectEarlierWritten(
      [
        { speaker: "user", text: "Typed" },
        { speaker: "user", text: "Spoken", spoken: true },
        { speaker: "model", text: "Answer" },
      ],
      WITH_TALK,
    );

    expect(selected.at(-1)?.answers).toBe(selected[0]?.id);
  });

  test("with talk in it, keeps the newest typed request and its answer before newer talk", () => {
    const history: SpokenHistoryLine[] = [
      { speaker: "user", text: "Typed request" },
      { speaker: "model", text: "Its answer" },
      ...Array.from({ length: 5 }, (_, index) => ({
        speaker: "model" as const,
        text: `Talk ${index + 1}`,
        spoken: true as const,
      })),
    ];

    expect(texts(history, { limit: 3, takesTalk: true })).toEqual([
      "Typed request",
      "Its answer",
      "Talk 5",
    ]);
  });

  test("without talk, keeps the newest entries up to the limit", () => {
    const history: SpokenHistoryLine[] = Array.from({ length: 5 }, (_, index) => ({
      speaker: "user" as const,
      text: `Typed ${index + 1}`,
    }));

    expect(texts(history, { limit: 2, takesTalk: true })).toEqual(["Typed 4", "Typed 5"]);
  });

  test("leaves out an entry with no letter, digit or symbol", () => {
    expect(texts([{ speaker: "model", text: "...", spoken: true }])).toEqual([]);
  });
});
