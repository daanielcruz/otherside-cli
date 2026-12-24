import { describe, expect, test } from "bun:test";
import type { McpServerInspection } from "@/kernel/mcp/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import type { McpServerRow } from "@/ui/panels/mcp/data.ts";
import { renderMcpList } from "@/ui/panels/mcp/list.ts";

const WIDTH = 100;
const TOOL = { name: "lookup", description: "", inputSchema: {} };

function server(
  name: string,
  inspection: Partial<McpServerInspection>,
  enabled = true,
): McpServerRow {
  return {
    name,
    config: { type: "stdio", command: "fixture", args: [] },
    source: { scope: "user", path: "/fixture/home/mcp.json" },
    enabled,
    inspection: { status: "connected", statusText: "", tools: [], error: null, ...inspection },
  };
}

const ROSTER: McpServerRow[] = [
  server("notes", { tools: [TOOL, TOOL] }),
  server("broken", { status: "failed", error: "exit 3" }),
  server("remote-docs", { status: "needs-auth" }),
  server("paused", { status: "disabled" }, false),
  server("quiet", {}),
];

function screen(rows: McpServerRow[], serverIndex: number, terminalRows = 40): string[] {
  return renderMcpList({
    rows,
    loading: false,
    error: null,
    serverIndex,
    terminalRows,
    width: WIDTH,
  }).map((line) => stripAnsi(line).trimEnd());
}

describe("MCP server list", () => {
  test("leads every row with its status glyph and aligns the facts after the widest name", () => {
    const rows = screen(ROSTER, 0);
    const title = rows.indexOf("  Manage MCP servers");

    expect(rows[title + 1]).toBe("  5 servers");
    expect(rows[title + 3]).toMatch(/^ {4}User MCPs \((?:\/|[A-Z]:\\).+(\)|…)$/);
    expect(rows.slice(title + 4, title + 9)).toEqual([
      "  ❯ ✘ broken",
      "    ✔ notes         2 tools",
      "    ◯ paused",
      "    ⚠ quiet         no tools · connected",
      "    ⚠ remote-docs   needs authentication",
    ]);
  });

  test("points at the debug log when a server failed, then the key hints one column in", () => {
    const rows = screen(ROSTER, 0);
    const hint = rows.indexOf("  ※ Run otherside --debug to see error logs");

    expect(hint).toBeGreaterThan(0);
    expect(rows[hint - 1]).toBe("");
    expect(rows[hint + 2]).toBe(" ↑/↓ to navigate · Enter to confirm · Esc to cancel");
  });

  test("a healthy roster carries no debug hint", () => {
    const rows = screen([server("notes", { tools: [TOOL] })], 0);
    expect(rows.join("\n")).not.toContain("--debug");
  });

  test("a roster taller than the frame windows around the cursor and counts what it hides", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      server(`server-${String(index).padStart(2, "0")}`, { tools: [TOOL] }),
    );
    const rows = screen(many, 15, 24);
    const body = rows.join("\n");

    expect(body).toContain("❯ ✔ server-15");
    expect(body).toMatch(/ {4}↑ \d+ more above/);
    expect(body).toMatch(/ {4}↓ \d+ more below/);
    expect(rows.length).toBeLessThanOrEqual(24);
  });
});
