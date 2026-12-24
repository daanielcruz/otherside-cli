import { describe, expect, it } from "bun:test";
import type { McpServerInspection, McpToolInfo } from "@/kernel/mcp/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { McpServerRow } from "@/ui/panels/mcp/data.ts";
import { renderMcpToolsList } from "@/ui/panels/mcp/tools.ts";
import { Glyph } from "@/ui/theme/theme.ts";

const WIDTH = 80;
const TERMINAL_ROWS = 30;

const tool = (index: number): McpToolInfo => ({
  name: `tool-${index}`,
  description: `placeholder tool ${index}`,
  inputSchema: {},
});

const serverWithTools = (count: number): McpServerRow => {
  const inspection: McpServerInspection = {
    status: "connected",
    statusText: "connected",
    tools: Array.from({ length: count }, (_, index) => tool(index)),
    error: null,
  };
  return {
    name: "placeholder-server",
    config: { type: "stdio", command: "placeholder", args: [] },
    enabled: true,
    inspection,
  };
};

const render = (count: number, toolIndex: number): string[] =>
  renderMcpToolsList({
    server: serverWithTools(count),
    toolIndex,
    terminalRows: TERMINAL_ROWS,
    width: WIDTH,
  }).map(stripAnsi);

describe("mcp tools list window", () => {
  it("shows the shared overflow markers instead of per-row arrows", () => {
    const lines = render(9, 6);
    expect(lines.some((line) => line.includes("↑ more above"))).toBe(true);
    expect(lines.some((line) => line.includes("↓ more below"))).toBe(true);
    // The arrow never leaks into a tool row's marker column.
    expect(lines.some((line) => /^\s*[↑↓]\s+\d+\./.test(line))).toBe(false);
  });

  it("omits markers when every tool fits", () => {
    const lines = render(3, 1);
    expect(lines.some((line) => line.includes("more above"))).toBe(false);
    expect(lines.some((line) => line.includes("more below"))).toBe(false);
  });

  it("keeps the selection chevron and counts the cursor once the roster pages", () => {
    const lines = render(9, 6);
    expect(lines.some((line) => line.includes("Tools for placeholder-server (7/9)"))).toBe(true);
    expect(lines).toContain(`  ${Glyph.chevron}tool-6`);
  });

  it("names each tool once, without numbers, with its hints aligned after the widest name", () => {
    const server = serverWithTools(2);
    server.inspection.tools[0] = { ...tool(0), readOnlyHint: true, openWorldHint: true };
    const lines = renderMcpToolsList({
      server,
      toolIndex: 0,
      terminalRows: TERMINAL_ROWS,
      width: WIDTH,
    })
      .map(stripAnsi)
      .map((line) => line.trimEnd());

    expect(lines).toContain("  Tools for placeholder-server");
    expect(lines).toContain("  2 tools");
    expect(lines).toContain(`  ${Glyph.chevron}tool-0   read-only · open-world`);
    expect(lines).toContain("    tool-1");
    expect(lines).toContain("  ↑/↓ to navigate · Enter to select · Esc to back");
  });

  it("keeps the cursor row inside the window at the edges", () => {
    const top = render(9, 0);
    expect(top.some((line) => line.includes("tool-0"))).toBe(true);
    expect(top.some((line) => line.includes("more above"))).toBe(false);

    const bottom = render(9, 8);
    expect(bottom.some((line) => line.includes("tool-8"))).toBe(true);
    expect(bottom.some((line) => line.includes("more below"))).toBe(false);
  });
});
