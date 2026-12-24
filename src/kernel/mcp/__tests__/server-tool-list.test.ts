import { describe, expect, it } from "bun:test";
import {
  PROMPTS_CHANGED_NOTICE,
  RESOURCES_CHANGED_NOTICE,
  TOOLS_CHANGED_NOTICE,
} from "@/kernel/mcp/protocol/constants.ts";
import type { McpToolInfo } from "@/kernel/mcp/protocol/types.ts";
import { ServerToolList } from "@/kernel/mcp/transport/tool-list.ts";

function tool(name: string): McpToolInfo {
  return { name, description: `${name} for a fictional lantern`, inputSchema: { type: "object" } };
}

function listing(...batches: McpToolInfo[][]): {
  list: () => Promise<McpToolInfo[]>;
  calls: () => number;
} {
  let calls = 0;
  return {
    list: async () => batches[Math.min(calls++, batches.length - 1)] ?? [],
    calls: () => calls,
  };
}

describe("a server's tool list", () => {
  it("is listed once and kept", async () => {
    const toolList = new ServerToolList();
    const server = listing([tool("lantern_lookup")]);

    await toolList.read(server.list);
    expect(await toolList.read(server.list)).toEqual([tool("lantern_lookup")]);
    expect(server.calls()).toBe(1);
  });

  it("is listed again after the server says its tools changed", async () => {
    const toolList = new ServerToolList();
    const server = listing([], [tool("lantern_lookup")]);

    expect(await toolList.read(server.list)).toEqual([]);
    toolList.observe(TOOLS_CHANGED_NOTICE);

    expect(await toolList.read(server.list)).toEqual([tool("lantern_lookup")]);
    expect(server.calls()).toBe(2);
  });

  it("stays when a notice is about something other than tools", async () => {
    const toolList = new ServerToolList();
    const server = listing([tool("lantern_lookup")], []);

    await toolList.read(server.list);
    toolList.observe(RESOURCES_CHANGED_NOTICE);
    toolList.observe(PROMPTS_CHANGED_NOTICE);

    expect(await toolList.read(server.list)).toEqual([tool("lantern_lookup")]);
    expect(server.calls()).toBe(1);
  });

  it("does not keep a listing that was under way when the tools changed", async () => {
    const toolList = new ServerToolList();
    let answer: (tools: McpToolInfo[]) => void = () => {};
    const inFlight = toolList.read(
      () =>
        new Promise<McpToolInfo[]>((resolve) => {
          answer = resolve;
        }),
    );

    toolList.observe(TOOLS_CHANGED_NOTICE);
    answer([]);

    expect(await inFlight).toEqual([]);
    expect(await toolList.read(async () => [tool("lantern_lookup")])).toEqual([
      tool("lantern_lookup"),
    ]);
  });
});
