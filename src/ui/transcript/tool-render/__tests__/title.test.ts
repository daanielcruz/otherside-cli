import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { register, unregister } from "@/engine/tools/registry.ts";
import { wireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { makeMcpRenderHooks } from "@/kernel/mcp/runtime/manager.ts";
import { osc8UrlLink } from "@/terminal-runtime/terminal/hyperlink-sequences.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Color, Glyph, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { toolTitleRows, WHOLE_TITLE } from "@/ui/transcript/tool-render/title.ts";

const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
  registerAllBuiltins();
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

const BASH_HEAD = `${Glyph.bullet} Bash(`;
const BASH_INDENT = " ".repeat(stringWidth(`${Glyph.bullet} Bash`));

const PYTHON_COMMAND = [
  "python3 -c '",
  "import json",
  "import sys",
  'rows = [{"name": "alpha", "size": 3}, {"name": "beta", "size": 5}]',
  "for row in rows:",
  "    print(json.dumps(row, sort_keys=True))",
  'print("total", sum(row["size"] for row in rows))',
  "sys.exit(0)",
  "'",
].join("\n");

function plain(rows: readonly string[]): string[] {
  return rows.map((row) => stripAnsi(row));
}

function bashTitle(command: string, width: number, presentation: TranscriptPresentation): string[] {
  return plain(
    formatToolLines(
      { name: "Bash", args: { command }, status: "ok", payload: null },
      width,
      presentation,
    ),
  );
}

/** The argument as the rows show it: the head peeled off the first, the indent off the rest. */
function argumentOf(rows: readonly string[], head: string, indent: string): string {
  return rows.map((row, index) => row.slice(index === 0 ? head.length : indent.length)).join("");
}

describe("compact Bash title", () => {
  it("renders a short one-line command exactly as it reads", () => {
    expect(bashTitle("git status --short", 120, "compact")).toEqual([
      `${Glyph.bullet} Bash(git status --short)`,
    ]);
  });

  it("shows the first two lines of a longer command, aligned inside the bracket", () => {
    for (const width of [120, 72]) {
      expect(bashTitle(PYTHON_COMMAND, width, "compact")).toEqual([
        `${BASH_HEAD}python3 -c '`,
        `${BASH_INDENT}import json…)`,
      ]);
    }
  });

  it("shows a two-line command whole, with no ellipsis", () => {
    expect(bashTitle("cd /workspace\n  && make test", 120, "compact")).toEqual([
      `${BASH_HEAD}cd /workspace`,
      `${BASH_INDENT}  && make test)`,
    ]);
  });

  it("clips a long one-line command at 160 characters and wraps the rest under the bracket", () => {
    const command = `grep -rn ${"pattern-".repeat(40)} src`;
    for (const width of [120, 72]) {
      const rows = bashTitle(command, width, "compact");

      for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      for (const row of rows.slice(1)) expect(row).toStartWith(BASH_INDENT);
      expect(argumentOf(rows, BASH_HEAD, BASH_INDENT)).toBe(`${command.slice(0, 160)}…)`);
    }
  });

  it("keeps a command of exactly 160 characters whole", () => {
    const command = `echo ${"x".repeat(155)}`;

    expect(argumentOf(bashTitle(command, 200, "compact"), BASH_HEAD, BASH_INDENT)).toBe(
      `${command})`,
    );
  });

  it("leaves the file a sed edit names to the path shortening, not the command cut", () => {
    const file = `${process.cwd()}/${"nested-directory/".repeat(12)}sample.ts`;
    const rows = plain(
      formatToolLines(
        { name: "Bash", args: { command: `sed -i 's/a/b/' ${file}` }, status: "ok", payload: null },
        320,
        "compact",
      ),
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEndWith("sample.ts)");
  });

  it("never splits a character at the cut, and wraps wide ones in cells", () => {
    const command = `echo ${"廣😀".repeat(80)}`;
    for (const width of [72, 73]) {
      const rows = bashTitle(command, width, "compact");
      const shown = argumentOf(rows, BASH_HEAD, BASH_INDENT);

      for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      // "echo " and 51 pairs fill 158 units; the next 廣 makes 159 and its 😀 would pass 160.
      expect(shown).toBe(`echo ${"廣😀".repeat(51)}廣…)`);
    }
  });
});

describe("detailed Bash title", () => {
  it("shows every line of the command, continuations aligned inside the bracket", () => {
    for (const presentation of ["detailed", "verbose"] as const) {
      const rows = bashTitle(PYTHON_COMMAND, 120, presentation);
      const lines = PYTHON_COMMAND.split("\n");

      expect(rows).toEqual([
        `${BASH_HEAD}${lines[0]}`,
        ...lines.slice(1, -1).map((line) => `${BASH_INDENT}${line}`),
        `${BASH_INDENT}${lines.at(-1)})`,
      ]);
    }
  });

  it("wraps a line wider than the terminal under the bracket without dropping a cell", () => {
    const rows = bashTitle(PYTHON_COMMAND, 50, "detailed");

    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(50);
    for (const row of rows.slice(1)) expect(row).toStartWith(BASH_INDENT);
    const argument = argumentOf(rows, BASH_HEAD, BASH_INDENT);
    expect(argument).toContain('{"name": "beta", "size": 5}');
    expect(argument).toContain('sum(row["size"] for row in rows))');
  });

  it("expands tabs and drops carriage returns, so each row stays one physical row", () => {
    const rows = bashTitle("cat <<'EOF'\r\n\tindented\r\nEOF", 80, "detailed");

    expect(rows).toEqual([
      `${BASH_HEAD}cat <<'EOF'`,
      `${BASH_INDENT}    indented`,
      `${BASH_INDENT}EOF)`,
    ]);
  });
});

describe("nested and skill Bash rows", () => {
  function nestedRows(presentation: TranscriptPresentation, width = 80): string[] {
    return plain(
      formatToolLines(
        {
          name: "Agent",
          args: { subagent_type: "general-purpose", description: "scan" },
          status: "ok",
          payload: null,
          nested: [{ toolName: "Bash", args: { command: PYTHON_COMMAND }, running: false }],
        },
        width,
        presentation,
      ),
    ).slice(1);
  }

  it("keeps a compact nested call on one closed row, its first line only", () => {
    expect(nestedRows("compact")).toEqual([`${GUTTER_HEAD}Bash(python3 -c '…)`]);
  });

  it("clips a long nested call to its row and still closes it", () => {
    const command = `grep -rn ${"pattern-".repeat(40)} src`;
    const rows = plain(
      formatToolLines(
        {
          name: "Agent",
          args: { subagent_type: "general-purpose", description: "scan" },
          status: "ok",
          payload: null,
          nested: [{ toolName: "Bash", args: { command }, running: true }],
        },
        72,
        "compact",
      ),
    ).slice(1, 2);

    expect(rows[0]).toStartWith(`${GUTTER_HEAD}Bash(grep -rn pattern-`);
    expect(rows[0]).toEndWith("…)");
    expect(stringWidth(rows[0] ?? "")).toBe(72);
  });

  it("shows the whole nested command in the detailed view, one line per row", () => {
    const rows = nestedRows("detailed");
    const indent = `${GUTTER_CONT}${" ".repeat("Bash".length)}`;

    expect(rows[0]).toBe(`${GUTTER_HEAD}Bash(python3 -c '`);
    expect(rows.slice(1, -1)).toEqual(
      PYTHON_COMMAND.split("\n")
        .slice(1, -1)
        .map((line) => `${indent}${line}`),
    );
    expect(rows.at(-1)).toBe(`${indent}')`);
    for (const row of rows) expect(row).not.toContain("\n");
  });

  it("lays a skill's Bash call out like any other title", () => {
    const skill = (presentation: TranscriptPresentation): string[] =>
      plain(
        entryLines(
          {
            kind: "skill",
            text: "",
            isError: false,
            progress: [
              { kind: "tool", toolName: "Bash", args: { command: PYTHON_COMMAND }, status: "ok" },
            ],
          },
          72,
          presentation,
        ),
      );

    expect(skill("compact")).toEqual([
      `${GUTTER_HEAD}Bash(python3 -c '`,
      `${GUTTER_CONT}${" ".repeat("Bash".length)}import json…)`,
    ]);
    expect(skill("detailed").at(-1)).toBe(`${GUTTER_CONT}${" ".repeat("Bash".length)}')`);
  });
});

describe("MCP title", () => {
  const SERVER = "plugin:playwright:playwright";
  const WIRE_NAME = wireToolName(SERVER, "browser_evaluate");
  const HEAD = `${Glyph.bullet} ${SERVER} - Evaluate JavaScript (MCP)(`;
  const FUNCTION_SOURCE = [
    "() => {",
    "  return {",
    "    title: document.title,",
    "    text: document.body.innerText,",
    "    links: Array.from(document.querySelectorAll('a')).map((link) => link.href),",
    "  };",
    "}",
  ].join("\n");

  beforeAll(() => {
    register({
      schema: { name: WIRE_NAME, description: "sample", inputSchema: { type: "object" } },
      run: async (call) => ({ tool_use_id: call.id, content: "", isError: false }),
      render: makeMcpRenderHooks(SERVER, {
        name: "browser_evaluate",
        title: "Evaluate JavaScript",
        description: "sample",
      }),
    });
  });

  afterAll(() => {
    unregister(WIRE_NAME);
  });

  function mcpRows(presentation: TranscriptPresentation, width: number): string[] {
    return plain(
      formatToolLines(
        { name: WIRE_NAME, args: { function: FUNCTION_SOURCE }, status: "ok", payload: null },
        width,
        presentation,
      ),
    );
  }

  it("ends the one compact row on its closing bracket, cutting the argument instead", () => {
    for (const width of [160, 120, 90]) {
      const rows = mcpRows("compact", width);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toStartWith(`${HEAD}function: "() => {\\n`);
      expect(rows[0]).toEndWith("…)");
      expect(stringWidth(rows[0] ?? "")).toBe(width);
    }
    // The escaped line breaks are the serialized value, not breaks of the row.
    expect(mcpRows("compact", 160)[0]).toContain("{\\n  return {\\n    title: document.title,\\n");
  });

  it("shows the whole serialized argument in the detailed view", () => {
    const rows = mcpRows("detailed", 120);
    const text = rows.map((row) => row.trim()).join(" ");

    expect(text).toContain("map((link) => link.href)");
    expect(rows.at(-1)).toEndWith('}")');
  });
});

describe("tool title layout", () => {
  const head = renderTextWithStyles("Tool", { bold: true });
  const style = { color: Color.toolBody };

  it("keeps the suffix after the closing bracket when the argument is cut", () => {
    const suffix = renderTextWithStyles(" model-a", { color: Color.muted });
    const rows = plain(
      toolTitleRows(
        { head, headWidth: 4, argument: "a".repeat(200), argumentStyle: style, suffix },
        40,
        { rows: 1 },
      ),
    );

    expect(rows).toEqual([`Tool(${"a".repeat(25)}…) model-a`]);
  });

  it("cuts a styled argument by painted cells, not by its escape bytes", () => {
    const argument = renderTextWithStyles("x".repeat(100), { color: Color.error });
    const rows = toolTitleRows({ head, headWidth: 4, argument, argumentStyle: style }, 30, {
      rows: 1,
    });

    expect(plain(rows)).toEqual([`Tool(${"x".repeat(23)}…)`]);
    expect(stringWidth(rows[0] ?? "")).toBe(30);
  });

  it("counts only the visible characters of a linked argument", () => {
    const link = (label: string): string =>
      osc8UrlLink({ url: `https://example.test/${"segment/".repeat(40)}`, label });
    const limit = { characters: 20 };

    const short = toolTitleRows(
      { head, headWidth: 4, argument: link("src/sample.ts"), argumentStyle: style },
      80,
      limit,
    );
    expect(plain(short)).toEqual(["Tool(src/sample.ts)"]);

    const long = toolTitleRows(
      { head, headWidth: 4, argument: link("x".repeat(30)), argumentStyle: style },
      80,
      limit,
    );
    expect(plain(long)).toEqual([`Tool(${"x".repeat(20)}…)`]);
    // The link closes where the visible text is cut, before the ellipsis and the bracket.
    expect(long[0]).toContain(`${"x".repeat(20)}\x1b]8;;\x1b\\…)`);
  });

  it("lets an unbounded title run to its end", () => {
    const rows = plain(
      toolTitleRows(
        { head, headWidth: 4, argument: "b".repeat(70), argumentStyle: style },
        40,
        WHOLE_TITLE,
      ),
    );

    expect(rows).toEqual([`Tool(${"b".repeat(35)}`, `    ${"b".repeat(35)})`]);
  });
});
