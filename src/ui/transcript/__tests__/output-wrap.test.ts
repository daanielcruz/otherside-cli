import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import { GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";
import { type TranscriptPresentation, wrapOutputRows } from "@/ui/transcript/presentation.ts";
import { formatToolPayloadLines } from "@/ui/transcript/string-view-tool.ts";
import type { ToolPayload } from "@/ui/transcript/tool-render/types.ts";

const originalColor = chalk.level;
beforeAll(() => {
  chalk.level = 3;
});
afterAll(() => {
  chalk.level = originalColor;
});

const WIDTH = 60;
const SENTENCE =
  "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho";
/** Its fiftieth cell, the row width less ten, falls inside "iotas". */
const OUTPUT =
  "alpha beta gamma delta epsilon zeta eta theta iotas kappa lambda mu nu xi omicron pi rho";

/** Fifty-six cells: it fits the row's body but not a box five cells narrower than the row. */
const EDGE = `${"x".repeat(50)} abcde`;

function rows(
  payload: ToolPayload,
  presentation: TranscriptPresentation,
  status: "ok" | "error" = "ok",
): string[] {
  return formatToolPayloadLines(payload, status, WIDTH, presentation).map((row) =>
    stripVTControlCharacters(row).slice(GUTTER_HEAD.length),
  );
}

const bash = (stdout: string, stderr = "", exitCode = 0): ToolPayload => ({
  kind: "bash",
  stdout,
  stderr,
  exitCode,
});
const mcp = (text: string): ToolPayload => ({ kind: "mcp", blocks: [{ type: "text", text }] });

describe("command output in a collapsed preview", () => {
  it("cuts each line every row width less ten cells, words included", () => {
    expect(rows(bash(OUTPUT), "compact")).toEqual([
      "alpha beta gamma delta epsilon zeta eta theta iota",
      "s kappa lambda mu nu xi omicron pi rho",
    ]);
  });

  it("keeps the space a cut lands before and drops the blanks it leaves at a row's end", () => {
    expect(rows(bash(SENTENCE), "compact")).toEqual([
      "alpha beta gamma delta epsilon zeta eta theta iota",
      " kappa lambda mu nu xi omicron pi rho",
    ]);
    expect(rows(bash(`${"x".repeat(49)} ${"y".repeat(10)}`), "compact")).toEqual([
      "x".repeat(49),
      "y".repeat(10),
    ]);
  });

  it("cuts a structured MCP result's lines the same way", () => {
    expect(rows(mcp(JSON.stringify({ note: OUTPUT })), "compact")).toEqual([
      "{",
      '  "note": "alpha beta gamma delta epsilon zeta eta',
      ' theta iotas kappa lambda mu nu xi omicron pi rho"',
      "}",
    ]);
  });
});

describe("command output shown whole", () => {
  for (const presentation of ["verbose", "detailed"] as const) {
    it(`wraps on words at the row width less ten in ${presentation} presentation`, () => {
      expect(rows(bash(OUTPUT), presentation)).toEqual([
        "alpha beta gamma delta epsilon zeta eta theta ",
        "iotas kappa lambda mu nu xi omicron pi rho",
      ]);
    });

    it(`wraps a structured MCP result on words in ${presentation} presentation`, () => {
      expect(rows(mcp(JSON.stringify({ note: OUTPUT })), presentation)).toEqual([
        "{",
        '  "note": "alpha beta gamma delta epsilon zeta eta',
        'theta iotas kappa lambda mu nu xi omicron pi rho"',
        "}",
      ]);
    });
  }

  it("wraps a failed command's message in a box five cells narrower than the row", () => {
    expect(rows(bash("", EDGE, 1), "compact", "error")).toEqual([
      "Error: Exit code 1",
      `${"x".repeat(50)} `,
      "abcde",
    ]);
  });

  it("wraps a failed command's message on words across the whole row", () => {
    expect(rows(bash("", OUTPUT, 1), "compact", "error")).toEqual([
      "Error: Exit code 1",
      "alpha beta gamma delta epsilon zeta eta theta iotas ",
      "kappa lambda mu nu xi omicron pi rho",
    ]);
  });
});

describe("a shell command typed at the prompt", () => {
  function typed(presentation: TranscriptPresentation): string[] {
    return entryLines(
      { kind: "bash_input", text: "sh show.sh", payload: bash(OUTPUT), status: "ok" },
      WIDTH,
      presentation,
    )
      .map((row) => stripVTControlCharacters(row))
      .filter((row) => row.startsWith(GUTTER_HEAD) || row.startsWith(GUTTER_CONT))
      .map((row) => row.slice(GUTTER_HEAD.length));
  }

  it("cuts its collapsed output like a tool's", () => {
    expect(typed("compact")).toEqual([
      "alpha beta gamma delta epsilon zeta eta theta iota",
      "s kappa lambda mu nu xi omicron pi rho",
    ]);
  });

  it("wraps its whole output in a box five cells narrower than the row", () => {
    const shown = entryLines(
      { kind: "bash_input", text: "sh show.sh", payload: bash(EDGE), status: "ok" },
      WIDTH,
      "verbose",
    ).map((row) => stripVTControlCharacters(row).slice(GUTTER_HEAD.length));
    expect(shown.slice(-2)).toEqual([`${"x".repeat(50)} `, "abcde"]);
  });

  it("wraps its whole output across the row, outside any tool's box", () => {
    expect(typed("verbose")).toEqual([
      "alpha beta gamma delta epsilon zeta eta theta iotas ",
      "kappa lambda mu nu xi omicron pi rho",
    ]);
  });
});

describe("text boxes outside command output", () => {
  it("wraps output rows on words", () => {
    expect(wrapOutputRows(SENTENCE, 30)).toEqual([
      "alpha beta gamma delta epsilon",
      "zeta eta theta iota kappa ",
      "lambda mu nu xi omicron pi rho",
    ]);
  });

  it("wraps a fenced code line on words", () => {
    const shown = renderMarkdownLines(`\`\`\`\n${SENTENCE}\n\`\`\``, 30).map((row) =>
      stripVTControlCharacters(row),
    );
    expect(shown).toEqual([
      "alpha beta gamma delta epsilon",
      "zeta eta theta iota kappa ",
      "lambda mu nu xi omicron pi rho",
    ]);
  });

  it("drops only the break space from a wrapped code row, keeping the rest of its run", () => {
    const shown = renderMarkdownLines("```\nab     cd\n```", 5).map((row) =>
      stripVTControlCharacters(row),
    );
    expect(shown).toEqual(["ab   ", " cd"]);
  });

  it("keeps the gutter continuation for wrapped rows", () => {
    const shown = formatToolPayloadLines(bash(OUTPUT), "ok", WIDTH, "verbose").map((row) =>
      stripVTControlCharacters(row),
    );
    expect(shown[1]?.startsWith(GUTTER_CONT)).toBe(true);
  });
});
