import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import chalk from "chalk";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";

const originalColor = chalk.level;
beforeEach(() => {
  chalk.level = 3;
});
afterEach(() => {
  chalk.level = originalColor;
});

it("keeps the transcript retry label unanimated after its countdown", () => {
  const clock = spyOn(Date, "now").mockReturnValue(14_999);
  const entry = {
    kind: "retry" as const,
    text: "API error",
    input: JSON.stringify({ attempt: 1, maxAttempts: 10, seconds: 5, startedAt: 10_000 }),
  };
  try {
    expect(entryLines(entry, 160).map(stripAnsi).join("\n")).toContain(
      "Retrying in 1s · attempt 1/10",
    );
    clock.mockReturnValue(15_000);
    const first = entryLines(entry, 160);
    expect(first.map(stripAnsi).join("\n")).toContain("Retrying… · attempt 1/10");
    clock.mockReturnValue(15_240);
    expect(entryLines(entry, 160)).toEqual(first);
  } finally {
    clock.mockRestore();
  }
});

for (const presentation of ["compact", "detailed"] as const) {
  it(`draws ${presentation} API errors with the assistant bullet and wrap indent`, () => {
    const text = "API Error: the request failed and the response could not finish";
    const rows = entryLines({ kind: "api_error", text }, 28, presentation);
    expect(rows[0]).toStartWith(renderTextWithStyles(`${Glyph.bullet} `, { color: Color.error }));
    expect(rows.map(stripAnsi)[0]).toStartWith(`${Glyph.bullet} API Error:`);
    expect(rows.length).toBeGreaterThan(1);
    expect(
      rows
        .slice(1)
        .map(stripAnsi)
        .every((row) => row.startsWith("  ") && !row.startsWith("   ")),
    ).toBe(true);
    // Every row carries the error colour itself rather than leaning on the row above.
    const colored = (body: string) => renderTextWithStyles(body, { color: Color.error });
    expect(rows).toEqual(
      rows
        .map(stripAnsi)
        .map((row, index) =>
          index === 0
            ? colored(`${Glyph.bullet} `) + colored(row.slice(2))
            : row.slice(0, 2) + colored(row.slice(2)),
        ),
    );
  });
}
