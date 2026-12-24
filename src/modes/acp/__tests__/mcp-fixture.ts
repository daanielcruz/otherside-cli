import { createInterface } from "node:readline";
import { isRecord } from "@/kernel/std/value-guards.ts";

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const frame: unknown = JSON.parse(line);
  if (!isRecord(frame) || !("id" in frame)) continue;
  let result: unknown = {};
  if (frame.method === "initialize")
    result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" },
      instructions: "Return deterministic results.",
    };
  if (frame.method === "tools/list")
    result = {
      tools: [
        {
          name: "ping",
          description: "Return a test result",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
  if (frame.method === "tools/call")
    result = { content: [{ type: "text", text: "MCP session result" }] };
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
}
