/**
 * A stdio MCP server with one fictional tool, `FIXTURE_TOOL_NAME`.
 *
 * It answers `initialize` at once. With `FIXTURE_PUBLISH_WHEN_FILE` set it lists
 * no tools until that file exists, then announces
 * `notifications/tools/list_changed` (unless `FIXTURE_ANNOUNCE=0`); without it
 * the tool is listed from the start.
 *
 * `FIXTURE_ONLINE_WHEN_FILE` keeps the server offline (it exits on launch)
 * until that file exists; `FIXTURE_EXIT_WHEN_FILE` takes a running server down
 * once that file exists.
 */

import { existsSync } from "node:fs";

const onlineWhenFile = process.env.FIXTURE_ONLINE_WHEN_FILE;
if (onlineWhenFile !== undefined && !existsSync(onlineWhenFile)) process.exit(1);

const exitWhenFile = process.env.FIXTURE_EXIT_WHEN_FILE;
if (exitWhenFile !== undefined) {
  setInterval(() => {
    if (existsSync(exitWhenFile)) process.exit(0);
  }, 25);
}

const TOOL = {
  name: process.env.FIXTURE_TOOL_NAME ?? "lantern_lookup",
  description: "Looks up a lantern by its fictional serial number.",
  inputSchema: {
    type: "object",
    properties: { serial: { type: "string" } },
    required: ["serial"],
  },
};

const publishWhenFile = process.env.FIXTURE_PUBLISH_WHEN_FILE;
const announces = process.env.FIXTURE_ANNOUNCE !== "0";

let published = publishWhenFile === undefined;

function send(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
}

function publish(): void {
  if (published) return;
  published = true;
  if (announces) send({ method: "notifications/tools/list_changed" });
}

if (publishWhenFile !== undefined) {
  const poll = setInterval(() => {
    if (!existsSync(publishWhenFile)) return;
    clearInterval(poll);
    publish();
  }, 25);
}

function answer(frame: { id?: unknown; method?: unknown; params?: unknown }): void {
  if (frame.id === undefined) return;
  if (frame.method === "initialize") {
    send({
      id: frame.id,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "delayed-catalog-fixture", version: "1.0.0" },
        capabilities: { tools: { listChanged: true } },
      },
    });
    return;
  }
  if (frame.method === "tools/list") {
    send({ id: frame.id, result: { tools: published ? [TOOL] : [] } });
    return;
  }
  if (frame.method === "tools/call") {
    send({
      id: frame.id,
      result: { content: [{ type: "text", text: "Lantern 0000 is fictional." }] },
    });
    return;
  }
  send({
    id: frame.id,
    error: { code: -32601, message: `Method not found: ${String(frame.method)}` },
  });
}

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) answer(JSON.parse(line));
    newline = buffer.indexOf("\n");
  }
}
