import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import chalk from "chalk";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { formatToolPayloadLines } from "@/ui/transcript/string-view-tool.ts";
import { mcpOutputRows } from "@/ui/transcript/tool-render/mcp-output.ts";
import { payloadFromMeta, payloadFromResult } from "@/ui/transcript/tool-render/payload.ts";
import type { ToolPayload } from "@/ui/transcript/tool-render/types.ts";

const originalColor = chalk.level;
const originalLinks = process.env.FORCE_HYPERLINK;
beforeAll(() => {
  chalk.level = 3;
  process.env.FORCE_HYPERLINK = "1";
});
afterAll(() => {
  chalk.level = originalColor;
  if (originalLinks === undefined) delete process.env.FORCE_HYPERLINK;
  else process.env.FORCE_HYPERLINK = originalLinks;
});

function visible(
  payload: ToolPayload,
  presentation: "compact" | "verbose" | "detailed" = "compact",
  status: "ok" | "error" = "ok",
  width = 100,
): string[] {
  return formatToolPayloadLines(payload, status, width, presentation).map(stripVTControlCharacters);
}
const textBlock = (text: string): { type: "text"; text: string } => ({ type: "text", text });
const payload = (text: string): ToolPayload => ({ kind: "mcp", blocks: [textBlock(text)] });

describe("MCP output blocks", () => {
  test("a call moved to the background shows a hint, not the model's handoff text", () => {
    const result = payloadFromMeta({ kind: "mcp_background", task_id: "task-1" });
    if (!result) throw new Error("Missing MCP result");
    const rows = visible(result, "detailed");
    expect(rows).toEqual([`${GUTTER_HEAD}Running in the background (↓ to manage)`]);
  });

  test("separates mixed blocks under one result gutter", () => {
    const result = payloadFromMeta({
      kind: "mcp",
      blocks: [
        textBlock("Before"),
        { type: "image", path: "/fixture/image.png" },
        textBlock('{"ok":true}'),
        textBlock("After"),
      ],
    });
    if (!result) throw new Error("Missing MCP result");
    expect(visible(result, "detailed")).toEqual([
      `${GUTTER_HEAD}Before`,
      GUTTER_CONT,
      `${GUTTER_CONT}[Image: source: /fixture/image.png]`,
      GUTTER_CONT,
      `${GUTTER_CONT}{`,
      `${GUTTER_CONT}  "ok": true`,
      `${GUTTER_CONT}}`,
      GUTTER_CONT,
      `${GUTTER_CONT}After`,
    ]);
  });

  test("places the expansion hint after the final content block", () => {
    const text = Array.from({ length: 200 }, (_, index) => `Line ${index + 1}`).join("\n");
    expect(visible({ kind: "mcp", blocks: [textBlock(text), textBlock("Final block")] })).toEqual([
      `${GUTTER_HEAD}Line 1`,
      `${GUTTER_CONT}Line 2`,
      `${GUTTER_CONT}Line 3`,
      GUTTER_CONT,
      `${GUTTER_CONT}Final block`,
      `${GUTTER_CONT}… +197 lines (ctrl+o to expand)`,
    ]);
  });

  test("sums hidden rows across blocks in one final expansion hint", () => {
    const result: ToolPayload = {
      kind: "mcp",
      blocks: [
        textBlock("Summary"),
        textBlock(Array.from({ length: 9 }, (_, i) => `metadata ${i + 1}`).join("\n")),
        textBlock(Array.from({ length: 41 }, (_, i) => `transcript ${i + 1}`).join("\n")),
      ],
    };
    const rows = visible(result);
    expect(rows).toEqual([
      `${GUTTER_HEAD}Summary`,
      GUTTER_CONT,
      `${GUTTER_CONT}metadata 1`,
      `${GUTTER_CONT}metadata 2`,
      `${GUTTER_CONT}metadata 3`,
      GUTTER_CONT,
      `${GUTTER_CONT}transcript 1`,
      `${GUTTER_CONT}transcript 2`,
      `${GUTTER_CONT}transcript 3`,
      `${GUTTER_CONT}… +44 lines (ctrl+o to expand)`,
    ]);
    for (const mode of ["verbose", "detailed"] as const) {
      const expanded = visible(result, mode);
      expect(expanded).toHaveLength(53);
      expect(expanded).toContain(`${GUTTER_CONT}metadata 9`);
      expect(expanded.at(-1)).toBe(`${GUTTER_CONT}transcript 41`);
      expect(expanded.join("\n")).not.toContain("ctrl+o to expand");
    }
  });

  test("keeps transcript summary, data and text under a single marker", () => {
    const result: ToolPayload = {
      kind: "mcp",
      blocks: [
        textBlock("Model comparison | Example channel | 7:37"),
        textBlock("videoId: fixture-video\ntitle: Model comparison\nauthor: Example channel"),
        textBlock("Welcome to this explainer.\nThe second paragraph keeps its place."),
      ],
    };
    for (const mode of ["compact", "verbose", "detailed"] as const) {
      const rows = visible(result, mode);
      expect(rows.filter((row) => row.startsWith(GUTTER_HEAD))).toHaveLength(1);
      expect(rows).toEqual([
        `${GUTTER_HEAD}Model comparison | Example channel | 7:37`,
        GUTTER_CONT,
        `${GUTTER_CONT}videoId: fixture-video`,
        `${GUTTER_CONT}title: Model comparison`,
        `${GUTTER_CONT}author: Example channel`,
        GUTTER_CONT,
        `${GUTTER_CONT}Welcome to this explainer.`,
        `${GUTTER_CONT}The second paragraph keeps its place.`,
      ]);
    }
  });

  test("ignores empty blocks when choosing the first result row", () => {
    expect(
      visible({
        kind: "mcp",
        blocks: [textBlock(""), textBlock("first"), textBlock("  "), textBlock("last")],
      }),
    ).toEqual([`${GUTTER_HEAD}first`, GUTTER_CONT, `${GUTTER_CONT}last`]);
  });

  test("keeps the size warning and content inside the same result", () => {
    expect(visible({ kind: "mcp", warning: "Large result", blocks: [textBlock("first")] })).toEqual(
      [`${GUTTER_HEAD}Large result`, GUTTER_CONT, `${GUTTER_CONT}first`],
    );
  });

  test("shows four rows without a one-line expansion hint", () => {
    expect(visible(payload("one\ntwo\nthree\nfour"))).toEqual([
      `${GUTTER_HEAD}one`,
      `${GUTTER_CONT}two`,
      `${GUTTER_CONT}three`,
      `${GUTTER_CONT}four`,
    ]);
  });

  test("keeps all 200 plaintext rows and blank lines in detailed view", () => {
    const text = Array.from({ length: 200 }, (_, index) =>
      index % 4 === 0 ? "" : `Line ${index + 1}`,
    ).join("\n");
    const rows = visible(payload(text), "detailed");
    expect(rows).toHaveLength(200);
    expect(rows.at(-1)).toBe(`${GUTTER_CONT}Line 200`);
    expect(rows.join("\n")).not.toContain("ctrl+o to expand");
  });

  test("retains JSON indentation and Markdown strings as data", () => {
    const text = JSON.stringify({ keywords: ["**first**", "last"] }, null, 2);
    const rows = visible(payload(text), "detailed");
    expect(rows).toContain(`${GUTTER_CONT}    "last"`);
    expect(rows.join("\n")).toContain('"**first**"');
    expect(rows.map((row) => row.slice(GUTTER_HEAD.length)).join("\n")).toBe(text);
  });

  test("preserves fenced code indentation, blank lines, and literal Markdown", () => {
    const text = "```text\n  **literal**\n\n    next();\n```";
    expect(visible(payload(text), "detailed")).toEqual([
      `${GUTTER_HEAD}  **literal**`,
      GUTTER_CONT,
      `${GUTTER_CONT}    next();`,
    ]);
  });

  test("leaves unavailable images visible without inventing a file link", () => {
    const rows = formatToolPayloadLines(
      { kind: "mcp", blocks: [{ type: "image" }] },
      "ok",
      100,
      "detailed",
    );
    expect(rows.map(stripVTControlCharacters)).toEqual([`${GUTTER_HEAD}[Image]`]);
    expect(rows.join("\n")).not.toContain("file://");
  });

  test("adds the error label once, renders Markdown, and suppresses warnings", () => {
    const result: ToolPayload = {
      kind: "mcp",
      blocks: [textBlock("<tool_use_error>**Failure**</tool_use_error>"), textBlock("Details")],
      warning: "Large MCP response",
    };
    expect(visible(result, "detailed", "error")).toEqual([
      `${GUTTER_HEAD}Error: Failure`,
      GUTTER_CONT,
      `${GUTTER_CONT}Details`,
    ]);
  });

  test("renders headings, emphasis, lists, tables, and code through the transcript Markdown API", () => {
    const text =
      "# Otherside CLI\n\n**controle** e `value`\n\n- first\n- second\n\n| Name | Value |\n|---|---|\n| result | yes |\n\n```ts\nconst value = 1;\n```";
    const rows = formatToolPayloadLines(payload(text), "ok", 100, "detailed");
    const plain = rows.map(stripVTControlCharacters).join("\n");
    expect(plain).toContain("Otherside CLI");
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("```");
    expect(plain).toContain("- first");
    expect(plain).toContain("┌");
    expect(plain).toContain("const value = 1;");
    expect(rows.join("\n")).toContain("\x1b[1m");
  });

  test("aligns wrapped list continuations within the remaining gutter budget", () => {
    const rows = visible(payload("- alpha beta gamma delta epsilon"), "detailed", "ok", 24);
    expect(rows).toEqual([`${GUTTER_HEAD}- alpha beta gamma `, `${GUTTER_CONT}  delta epsilon`]);
    expect(rows.every((row) => stringWidth(row) <= 24)).toBe(true);
  });

  test("uses word boundaries in compact and expanded views", () => {
    for (const mode of ["compact", "verbose", "detailed"] as const) {
      const rows = visible(
        payload("**Otherside CLI** oferece controle total para todos."),
        mode,
        "ok",
        35,
      );
      expect(rows.join("\n")).not.toContain("**");
      expect(rows.join("\n")).not.toMatch(/con\n\s*trole/);
      expect(rows.every((row) => stringWidth(row) <= 35)).toBe(true);
    }
  });

  for (const width of [8, 12, 24, 60, 100]) {
    test(`bounds Unicode, long tokens, tables, and fold hints at ${width} columns`, () => {
      for (const text of [
        "x".repeat(500),
        "廣界🙂é ".repeat(40),
        "| Key | Value |\n|---|---|\n| first | " + "long".repeat(40) + " |",
        "```text\n  " + "x".repeat(100) + "\n```",
        "- " + "word ".repeat(50),
      ]) {
        for (const mode of ["compact", "detailed"] as const) {
          const rows = visible(payload(text), mode, "ok", width);
          expect(rows.length).toBeGreaterThan(0);
          expect(rows.every((row) => stringWidth(row) <= width)).toBe(true);
          expect(rows.join("")).not.toContain("�");
        }
      }
    });
  }

  test("folds rendered rows and restores the exact expanded content", () => {
    const text = Array.from({ length: 8 }, (_, index) => `- **row ${index + 1}**`).join("\n");
    const compact = visible(payload(text));
    const detailed = visible(payload(text), "detailed");
    expect(compact).toHaveLength(4);
    expect(compact.at(-1)).toContain("+5 lines (ctrl+o to expand)");
    expect(detailed).toHaveLength(8);
    expect(detailed).toEqual(visible(payload(text), "verbose"));
    expect(compact.slice(0, 3)).toEqual(detailed.slice(0, 3));
  });

  test("sanitizes terminal escapes before interpreting Markdown", () => {
    const text = "\x1b[2J**safe**\x1b]8;;https://evil.test\x07hidden\x1b]8;;\x07\u009b31m";
    const rows = formatToolPayloadLines(payload(text), "ok", 60, "detailed");
    expect(rows.join("\n")).not.toContain("https://evil.test");
    expect(rows.join("\n")).not.toContain("\x1b[2J");
    expect(rows.join("\n")).not.toContain("\u009b");
    expect(rows.map(stripVTControlCharacters).join("\n")).toContain("safehidden");
  });

  test("keeps remote resource links inert unless the target is a web URL", () => {
    const text =
      "[Local](./missing.csv) [Unsafe](javascript:alert) [Resource](mcp://fixture/item)\n\n[Web](https://example.test/page)\n\n| Link |\n|---|\n| [Table](./missing.csv) |";
    const rows = formatToolPayloadLines(payload(text), "ok", 100, "detailed");
    expect(rows.join("\n")).not.toContain("file://");
    expect(rows.join("\n")).not.toContain("\x1b]8;;javascript:");
    expect(rows.join("\n")).not.toContain("\x1b]8;;mcp:");
    expect(rows.join("\n")).toContain("\x1b]8;;https://example.test/page");
    expect(rows.map(stripVTControlCharacters).join("\n")).toContain("./missing.csv");
  });

  test("preserves serialized resource descriptors and source values", () => {
    const blocks = [
      textBlock("[Resource link: Manual] https://example.test/manual (Read it)"),
      textBlock("[Resource from fixture at mcp://fixture/readme] **Contents**"),
    ];
    const before = JSON.stringify(blocks);
    const rows = mcpOutputRows({
      blocks,
      width: 60,
      presentation: "detailed",
      isError: false,
      suppressHead: true,
    });
    expect(rows.map(stripVTControlCharacters).join("\n")).toContain("Contents");
    expect(rows.every((row) => stripVTControlCharacters(row).startsWith(GUTTER_CONT))).toBe(true);
    expect(JSON.stringify(blocks)).toBe(before);
  });

  test("renders Markdown after long plaintext prefixes and separates equal-edge content", () => {
    const prefix = "plain ".repeat(100);
    const suffix = " tail".repeat(20);
    for (const word of ["first", "other"]) {
      const rows = visible(payload(`${prefix}\n\n**${word}**${suffix}`), "detailed");
      expect(rows.join("\n")).toContain(word);
      expect(rows.join("\n")).not.toContain("**");
    }
  });

  test("keeps JSON errors as literal data with a separate error label", () => {
    const text = '{"message":"**literal**","code":400}';
    const rows = visible(payload(text), "detailed", "error");
    expect(rows[0]).toBe(`${GUTTER_HEAD}Error:`);
    expect(rows.join("\n")).toContain('"**literal**"');
    expect(rows.join("\n")).toContain('"code": 400');
  });

  test("keeps long table values complete at narrow widths", () => {
    const value = "abcdefghij".repeat(20);
    const rows = visible(
      payload(`| Key | Value |\n|---|---|\n| item | ${value} |`),
      "detailed",
      "ok",
      12,
    );
    expect(rows.map((row) => row.slice(GUTTER_CONT.length).trim()).join("")).toContain(value);
  });

  test("routes metadata-free results and errors through the same Markdown presentation", () => {
    for (const name of ["mcp__one__search", "mcp__another__lookup"]) {
      for (const isError of [false, true]) {
        const result = payloadFromResult({ name, content: "**Formatted**", args: {}, isError });
        if (!result) throw new Error("Missing result");
        expect(visible(result, "detailed", isError ? "error" : "ok").join("\n")).not.toContain(
          "**",
        );
      }
    }
  });
});
