import { describe, expect, it } from "bun:test";
import {
  clipFlat,
  formatMcpResultText,
  tryFormatJsonContent,
  withoutBlankEdgeLines,
} from "@/ui/transcript/tool-render/format.ts";

describe("clipFlat neutralizes control characters", () => {
  it("drops carriage returns and spaces newlines so a row cannot be corrupted", () => {
    expect(clipFlat("a\rb\nc", 20)).toBe("ab c");
  });

  it("maps ESC and other C0 controls to a space (no raw escape sequences leak)", () => {
    const out = clipFlat("a\x1b[31mb\x07c", 20);
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    expect(out).toBe("a [31mb c");
  });

  it("still ellipsizes past the max length", () => {
    expect(clipFlat("abcdef", 4)).toBe("abc…");
  });
});

describe("MCP JSON text", () => {
  it("keeps object keys, nesting and multiline strings as JSON", () => {
    const value = {
      title: "Example",
      description: "First line\nSecond line",
      nested: { ok: true },
    };
    expect(formatMcpResultText(JSON.stringify(value))).toBe(JSON.stringify(value, null, 2));
  });

  it("keeps every array element and nested field in detailed content", () => {
    const value = { keywords: Array.from({ length: 35 }, (_, index) => `keyword-${index}`) };
    expect(formatMcpResultText(JSON.stringify(value))).toBe(JSON.stringify(value, null, 2));
  });

  it("formats content up to 10000 characters and leaves larger content intact", () => {
    const boundary = JSON.stringify({ value: "x".repeat(9988) });
    expect(boundary.length).toBe(10000);
    expect(formatMcpResultText(boundary)).toBe(JSON.stringify(JSON.parse(boundary), null, 2));
    const oversized = JSON.stringify({ value: "x".repeat(9989) });
    expect(formatMcpResultText(oversized)).toBe(oversized);
  });

  it("does not lose large integer precision or normalize a different numeric spelling", () => {
    for (const text of ['{"id":9007199254740993}', '{"amount":1.0}', '{"value":1e4}']) {
      expect(formatMcpResultText(text)).toBe(text);
    }
  });

  it("formats JSON lines independently without changing surrounding text", () => {
    expect(formatMcpResultText('Heading\n{"ok":true}\nTail')).toBe(
      'Heading\n{\n  "ok": true\n}\nTail',
    );
  });
});

describe("command output JSON lines", () => {
  it("redraws a scalar line without the whitespace around it", () => {
    expect(tryFormatJsonContent('   42\n  true\n  null\n"quoted"')).toBe(
      '42\ntrue\nnull\n"quoted"',
    );
  });

  it("keeps the leading spaces of a line that is not JSON", () => {
    expect(tryFormatJsonContent("  indented text\n    deeper indent")).toBe(
      "  indented text\n    deeper indent",
    );
  });

  it("indents an object or array line from the left edge", () => {
    expect(tryFormatJsonContent('  {"nested": {"k": "v"}}\n  [1, 2]')).toBe(
      '{\n  "nested": {\n    "k": "v"\n  }\n}\n[\n  1,\n  2\n]',
    );
  });

  it("leaves a line the redraw would change in substance as written", () => {
    for (const line of ['{"big": 12345678901234567890}', "1.0", "  1e3", '{"u":"\\u00e9"}']) {
      expect(tryFormatJsonContent(line)).toBe(line);
    }
  });
});

describe("blank edge lines", () => {
  it("drops whitespace-only lines before and after the content, keeping its indent", () => {
    expect(withoutBlankEdgeLines("\n  \n  first\n\n  last\n \n")).toBe("  first\n\n  last");
  });

  it("empties text with no content", () => {
    expect(withoutBlankEdgeLines("\n \n")).toBe("");
  });
});
