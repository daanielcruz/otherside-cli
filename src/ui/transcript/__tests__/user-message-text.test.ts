import { describe, expect, it } from "bun:test";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import {
  collapseLongUserMessage,
  foldUserMessage,
  userMessageLines,
} from "@/ui/transcript/user-message-text.ts";

describe("userMessageLines", () => {
  it("wraps at width minus the 2-column gutter and 1-column right padding", () => {
    const words = Array.from({ length: 14 }, (_, i) => `word${String(i).padStart(3, "0")}`).join(
      " ",
    );
    const lines = userMessageLines(words, 60);
    expect(lines).toEqual([
      "word000 word001 word002 word003 word004 word005 word006",
      "word007 word008 word009 word010 word011 word012 word013",
    ]);
  });

  it("counts hidden line breaks without off-by-one and renders the full-width hidden-lines divider", () => {
    const payload = Array.from(
      { length: 120 },
      (_, i) => `L${String(i + 1).padStart(4, "0")} ${"x".repeat(94)}`,
    ).join("\n");
    const folded = foldUserMessage(payload);
    expect(typeof folded).toBe("object");
    if (typeof folded === "object") {
      expect(folded.hiddenLines).toBe(71);
      expect(folded.hiddenChars).toBe(payload.length - 5_000);
    }
    expect(collapseLongUserMessage(payload, 80)).toContain("──── (71 lines hidden) ");

    const rendered = renderSettledEntries(200, [{ kind: "user", text: payload }], "compact").map(
      stripAnsi,
    );
    const dividerRow = rendered.find((row) => row.includes("(71 lines hidden)"));
    expect(dividerRow).toBeDefined();
    expect(dividerRow?.trimEnd()).toBe(`  ──── (71 lines hidden) ${"─".repeat(174)}`);
    expect(dividerRow?.length).toBe(200);
  });

  it("reports 0 hidden lines for a single giant line and avoids splitting surrogate pairs", () => {
    const singleLine = "a".repeat(12_000);
    const foldedSingle = foldUserMessage(singleLine);
    expect(typeof foldedSingle).toBe("object");
    if (typeof foldedSingle === "object") {
      expect(foldedSingle.hiddenLines).toBe(0);
    }

    const withSurrogates = `${"a".repeat(2_499)}😀${"b".repeat(6_000)}😀${"c".repeat(2_499)}`;
    const foldedSurrogates = foldUserMessage(withSurrogates);
    expect(typeof foldedSurrogates).toBe("object");
    if (typeof foldedSurrogates === "object") {
      expect(foldedSurrogates.head.length).toBe(2_499);
      expect(foldedSurrogates.tail.length).toBe(2_499);
    }
  });
});
