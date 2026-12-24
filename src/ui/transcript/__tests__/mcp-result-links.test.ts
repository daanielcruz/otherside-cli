import { afterEach, describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { payloadFromResult } from "@/ui/transcript/tool-render/payload.ts";

const originalForceHyperlink = process.env.FORCE_HYPERLINK;
const originalNoHyperlink = process.env.NO_HYPERLINK;

afterEach(() => {
  if (originalForceHyperlink === undefined) delete process.env.FORCE_HYPERLINK;
  else process.env.FORCE_HYPERLINK = originalForceHyperlink;
  if (originalNoHyperlink === undefined) delete process.env.NO_HYPERLINK;
  else process.env.NO_HYPERLINK = originalNoHyperlink;
});

describe("MCP result links", () => {
  for (const presentation of ["compact", "detailed"] as const) {
    for (const width of [40, 100, 120]) {
      test(`${presentation} keeps complete hyperlinks at ${width} columns`, () => {
        process.env.FORCE_HYPERLINK = "1";
        delete process.env.NO_HYPERLINK;
        const url = "https://example.com/watch?v=fixture";
        const payload = payloadFromResult({
          name: "mcp__fixture__video_info",
          args: {},
          content: JSON.stringify({ videoId: "fixture", url, title: "Example", lines: [1, 2, 3] }),
        });
        expect(payload?.kind).toBe("preview");
        if (payload?.kind !== "preview") throw new Error("Expected a text result");
        expect(payload.text).not.toContain("\x1b");
        const rows = formatToolLines(
          { name: "mcp__fixture__video_info", args: {}, status: "ok", payload },
          width,
          presentation,
        );
        const output = rows.join("\n");
        const visible = stripVTControlCharacters(output);
        expect(visible).not.toContain("]8;;");
        expect(output).toContain("\x1b]8;;https://example.com/watch?v=fixture\x1b\\");
        for (const row of rows) {
          const sequences = row.match(/\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)/g) ?? [];
          expect(sequences.length % 2).toBe(0);
          const withoutLinks = row.replace(/\x1b\]8;;[^\x1b\x07]*(?:\x1b\\|\x07)/g, "");
          expect(withoutLinks).not.toContain("]8;;");
        }
      });
    }
  }
});
