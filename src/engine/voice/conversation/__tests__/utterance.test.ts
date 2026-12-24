import { describe, expect, it } from "bun:test";
import {
  closesSameUtterance,
  extendsAdjacentUserUtterance,
  revisedLineIndex,
} from "../utterance.ts";

describe("a user final that closes an utterance again", () => {
  it("revises the latest user line when its utterance id is the same", () => {
    const lines = [
      { speaker: "model", turnId: "reply-0" },
      { speaker: "user", turnId: "utterance-1" },
    ];
    expect(revisedLineIndex(lines, { speaker: "user", turnId: "utterance-1" })).toBe(1);
  });

  it("revises the latest user line even after a model line closed since", () => {
    const lines = [
      { speaker: "user", turnId: "utterance-1" },
      { speaker: "model", turnId: "reply-1" },
    ];
    expect(revisedLineIndex(lines, { speaker: "user", turnId: "utterance-1" })).toBe(0);
  });

  it("adds a line when the latest user line closed another utterance", () => {
    const lines = [
      { speaker: "user", turnId: "utterance-1" },
      { speaker: "user", turnId: "utterance-2" },
    ];
    expect(revisedLineIndex(lines, { speaker: "user", turnId: "utterance-1" })).toBe(-1);
  });

  it("never revises with a model line or a line that names no utterance", () => {
    const earlier = { speaker: "user", turnId: "utterance-1" };
    expect(closesSameUtterance(earlier, { speaker: "model", turnId: "utterance-1" })).toBe(false);
    expect(closesSameUtterance({ speaker: "user" }, { speaker: "user" })).toBe(false);
    expect(closesSameUtterance(undefined, earlier)).toBe(false);
  });

  it("merges strict word-boundary extensions of the immediately preceding user line within 8 seconds", () => {
    const start = Date.parse("2030-01-01T19:00:00.000Z");
    const earlier = {
      speaker: "user",
      turnId: "user-1",
      text: "Read the readme.",
      at: start,
    };
    const extended = {
      speaker: "user",
      turnId: "user-2",
      text: "Read the readme and summarize it.",
      at: start + 8_000,
    };
    expect(extendsAdjacentUserUtterance(earlier, extended)).toBe(true);
    expect(revisedLineIndex([earlier], extended)).toBe(0);

    // Exact repeat stays two lines.
    expect(extendsAdjacentUserUtterance(earlier, { ...extended, text: "Read the readme." })).toBe(
      false,
    );
    expect(revisedLineIndex([earlier], { ...extended, text: "Read the readme." })).toBe(-1);

    // Must grow on a word boundary and within 8 seconds.
    expect(extendsAdjacentUserUtterance(earlier, { ...extended, text: "Read the readme2" })).toBe(
      false,
    );
    expect(extendsAdjacentUserUtterance(earlier, { ...extended, at: start + 8_001 })).toBe(false);

    // Minimum 2 words and 10 normalized characters.
    expect(
      extendsAdjacentUserUtterance(
        { speaker: "user", text: "Hello yes", at: start },
        { speaker: "user", text: "Hello yes please", at: start + 1_000 },
      ),
    ).toBe(false);
    expect(
      extendsAdjacentUserUtterance(
        { speaker: "user", text: "Understanding", at: start },
        { speaker: "user", text: "Understanding everything", at: start + 1_000 },
      ),
    ).toBe(false);

    // An intervening model line blocks adjacent extension.
    expect(
      revisedLineIndex([earlier, { speaker: "model", text: "Sure.", at: start + 500 }], extended),
    ).toBe(-1);
  });
});
