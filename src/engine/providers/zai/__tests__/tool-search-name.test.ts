import { describe, expect, it } from "bun:test";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { translateRequestZai, translateResponseZai } from "../translate.ts";

const ctx: RequestContext = {
  provider: "zai",
  model: "glm-5.3",
  effort: "high",
  permissionMode: "default",
  sessionId: "sess-glm-tool-search",
  cwd: "/tmp/glm-tool-search",
  agentic: true,
};

const toolSearch = {
  name: "ToolSearch",
  description: "Fetches full schema definitions for deferred tools.",
  input_schema: { type: "object", properties: { query: { type: "string" } } },
};
const bash = {
  name: "Bash",
  description: "Runs a shell command.",
  input_schema: { type: "object", properties: { command: { type: "string" } } },
};

interface WireBody {
  tools: Record<string, unknown>[];
  messages: { role: string; content: Record<string, unknown>[] }[];
}

function sse(events: Record<string, unknown>[]): AsyncIterable<Uint8Array> {
  const text = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return (async function* () {
    yield new TextEncoder().encode(text);
  })();
}

function toolCallStream(name: string): AsyncIterable<Uint8Array> {
  return sse([
    { type: "message_start", message: { id: "msg-1", usage: { input_tokens: 1 } } },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "call-1", name, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"query":"select:TaskCreate"}' },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
}

async function toolCallEvents(name: string): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of translateResponseZai(toolCallStream(name))) {
    if (event.kind === "tool_call_start" || event.kind === "tool_call_complete") {
      events.push(event);
    }
  }
  return events;
}

describe("zai ToolSearch wire name", () => {
  it("declares ToolSearch as FindTools and leaves every other declaration as it is", () => {
    const body = translateRequestZai(ctx, [], [toolSearch, bash]) as WireBody;

    expect(body.tools).toEqual([{ ...toolSearch, name: "FindTools" }, bash]);
  });

  it("replays a past ToolSearch call as FindTools and keeps its result and other calls", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Add a task." }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call-search",
            name: "ToolSearch",
            input: { query: "select:TaskCreate" },
          },
          { type: "tool_use", id: "call-bash", name: "Bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call-search", content: "Loaded: TaskCreate" },
          { type: "tool_result", tool_use_id: "call-bash", content: "notes.md" },
        ],
      },
    ];

    const body = translateRequestZai(ctx, messages, [toolSearch, bash]) as WireBody;

    expect(body.messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call-search",
            name: "FindTools",
            input: { query: "select:TaskCreate" },
          },
          { type: "tool_use", id: "call-bash", name: "Bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call-search", content: "Loaded: TaskCreate" },
          { type: "tool_result", tool_use_id: "call-bash", content: "notes.md" },
        ],
      },
    ]);
  });

  it("reads a FindTools call back as ToolSearch", async () => {
    expect(await toolCallEvents("FindTools")).toEqual([
      { kind: "tool_call_start", id: "call-1", name: "ToolSearch" },
      {
        kind: "tool_call_complete",
        id: "call-1",
        name: "ToolSearch",
        input: { query: "select:TaskCreate" },
      },
    ]);
  });

  it("keeps the name of any other call", async () => {
    expect(await toolCallEvents("Bash")).toEqual([
      { kind: "tool_call_start", id: "call-1", name: "Bash" },
      {
        kind: "tool_call_complete",
        id: "call-1",
        name: "Bash",
        input: { query: "select:TaskCreate" },
      },
    ]);
  });
});
