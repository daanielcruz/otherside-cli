import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { register, unregister } from "@/engine/tools/registry.ts";
import { makeMcpRenderHooks } from "@/kernel/mcp/index.ts";
import { stringWidth } from "@/terminal-runtime";
import { entryLines, renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { settledEntriesOf, settledEntriesOfEnded } from "@/ui/transcript/settled-boundary.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

function call(server = "fixture", running = false): Extract<SettledEntry, { kind: "tool" }> {
  return {
    kind: "tool",
    data: {
      name: `mcp__${server}__tool`,
      mcpIdentity: { server, tool: "Tool label" },
      args: { url: "https://example.com" },
      status: running ? "running" : "ok",
      ...(running ? { elapsedMs: 100 } : {}),
      payload: { kind: "preview", text: "Result body" },
    },
  };
}
const plain = (rows: readonly string[]): string[] => rows.map(stripVTControlCharacters);

describe("individual MCP call presentation", () => {
  const servers = ["fixture", "first", "second", "long-server-name"];

  beforeEach(() => {
    for (const server of servers) {
      register({
        schema: { name: `mcp__${server}__tool`, description: "", inputSchema: {} },
        render: makeMcpRenderHooks(server, { name: "tool", title: "Tool label", description: "" }),
        run: async (call) => ({ tool_use_id: call.id, content: "" }),
      });
    }
  });

  afterEach(() => {
    for (const server of servers) unregister(`mcp__${server}__tool`);
  });

  test("uses the normal tool header, arguments and result for a single call", () => {
    const entry = call();
    const rows = plain(entryLines(entry, 100));
    expect(rows).toEqual(plain(formatToolLines(entry.data, 100, "compact")));
    expect(rows.join("\n")).toContain("fixture - Tool label (MCP)");
    expect(rows.join("\n")).toContain("https://example.com");
    expect(rows.join("\n")).toContain("Result body");
  });

  test("shows each adjacent call separately in its original order", () => {
    const entries = [call("first"), call("second"), call("first")];
    const rows = plain(renderSettledEntries(100, entries, "compact"));
    expect(rows).toEqual(
      entries.flatMap((entry) => ["", ...plain(formatToolLines(entry.data, 100, "compact"))]),
    );
    expect(rows.filter((row) => row.includes("Tool label (MCP)"))).toHaveLength(3);
    expect(rows.filter((row) => row.includes("Result body"))).toHaveLength(3);
    expect(rows.join("\n")).not.toContain("3 times");
  });

  test("shows a running call without hiding the preceding call", () => {
    const entries = [call(), call("fixture", true)];
    const rows = plain(renderSettledEntries(100, entries, "compact"));
    expect(rows).toEqual(
      entries.flatMap((entry) => ["", ...plain(formatToolLines(entry.data, 100, "compact"))]),
    );
    expect(rows.filter((row) => row.includes("Tool label (MCP)"))).toHaveLength(2);
    expect(rows.join("\n")).not.toContain("Calling fixture");
  });

  test("does not combine calls across an assistant message", () => {
    const rows = plain(
      renderSettledEntries(
        100,
        [call(), { kind: "assistant", text: "Between" }, call()],
        "compact",
      ),
    );
    expect(rows.filter((row) => row.includes("fixture - Tool label (MCP)"))).toHaveLength(2);
    expect(rows.join("\n")).not.toMatch(/Call(?:ing|ed) fixture/);
  });

  test("shows each header and result in detailed view", () => {
    const text = plain(renderSettledEntries(100, [call(), call()], "detailed")).join("\n");
    expect(text).toContain("Tool label (MCP)");
    expect(text.match(/Result body/g)).toHaveLength(2);
    expect(text).not.toContain("Called fixture");
  });

  test.each([40, 60])("fits individual calls at %s columns", (width) => {
    const entry = call("long-server-name");
    const rows = plain(entryLines(entry, width));
    expect(rows).toEqual(plain(formatToolLines(entry.data, width, "compact")));
    expect(rows.every((row) => stringWidth(row) <= width)).toBe(true);
  });

  test("holds a whole open group outside native scrollback", () => {
    const head: SettledEntry = { kind: "assistant", text: "Stable head" };
    expect(settledEntriesOf([head, call(), call("fixture", true)])).toEqual([head]);
    expect(settledEntriesOf([head, call(), call()])).toEqual([head]);
  });

  test("archives the closing group of a conversation that has ended", () => {
    const head: SettledEntry = { kind: "assistant", text: "Stable head" };
    const closing = [head, call(), call()];
    expect(settledEntriesOfEnded(closing)).toBe(closing);
    const first = call();
    expect(settledEntriesOfEnded([head, first, call("fixture", true)])).toEqual([head, first]);
  });

  test("archives a growing group once without reflowing settled history", () => {
    const view = new StringViewTranscript();
    const head: SettledEntry = { kind: "assistant", text: "Stable head" };
    const first = call();
    const second = call();
    view.setEntries([head]);
    expect(view.takeScrollbackBatch(100).mode).toBe("reflow");
    view.setEntries([head, first]);
    expect(view.takeScrollbackBatch(100).mode).toBe("idle");
    expect(plain(view.renderLive(100)).join("\n")).toContain("fixture - Tool label (MCP)");
    view.setEntries([head, first, second]);
    expect(view.takeScrollbackBatch(100).mode).toBe("idle");
    expect(
      plain(view.renderLive(100)).filter((row) => row.includes("fixture - Tool label (MCP)")),
    ).toHaveLength(2);
    view.setEntries([head, first, second, { kind: "assistant", text: "Done" }]);
    const batch = view.takeScrollbackBatch(100);
    expect(batch.mode).toBe("add");
    if (batch.mode === "add") {
      expect(
        plain(batch.rows).filter((row) => row.includes("fixture - Tool label (MCP)")),
      ).toHaveLength(2);
      expect(plain(batch.rows).filter((row) => row.includes("Result body"))).toHaveLength(2);
    }
    expect(view.takeScrollbackBatch(100).mode).toBe("idle");
  });
});
