import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactFork } from "@/engine/background/subagents/fork/compact.ts";
import { announceForkAvailability } from "@/engine/background/subagents/fork/compose.ts";
import type { ForkSpec } from "@/engine/background/subagents/fork/types.ts";
import { requestQualifiesForExtendedCacheTtl } from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { clearReadStateForScope, readSetInsert } from "@/engine/tools/builtins/read/state.ts";
import * as tools from "@/engine/tools/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  buildAnthropicMessages,
  normalizeAnthropicSystemMessages,
  translateRequestAnthropic,
  translateResponseAnthropic,
} from "../translate.ts";

// A request's effort comes from the model catalog every session starts with. Without
// it this file would build bodies no session sends, and would read them differently
// depending on whether an earlier file in the same run had loaded the catalog.
bootstrapLlmApiRegistry();

async function* sse(chunks: string[]): AsyncIterable<Uint8Array> {
  const enc = new TextEncoder();
  for (const c of chunks) yield enc.encode(c);
}

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function messageStop(events: ProviderEvent[]) {
  return events.find((e) => e.kind === "message_stop") as
    | Extract<ProviderEvent, { kind: "message_stop" }>
    | undefined;
}

describe("translateResponseAnthropic stop reasons", () => {
  it("surfaces a refusal stop_reason with its explanation", async () => {
    const explanation = "This request triggered cyber-related safeguards.";
    const events = await collect(
      translateResponseAnthropic(
        sse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n',
          `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal","stop_details":{"type":"refusal","category":"cyber","explanation":${JSON.stringify(explanation)}}}}\n\n`,
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );
    const stop = messageStop(events);
    expect(stop?.stop_reason).toBe("refusal");
    expect(stop?.refusal).toBe(explanation);
  });

  it("maps end_turn to stop with no refusal field", async () => {
    const events = await collect(
      translateResponseAnthropic(
        sse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );
    const stop = messageStop(events);
    expect(stop?.stop_reason).toBe("stop");
    expect(stop?.refusal).toBeUndefined();
  });

  async function stopReasonFor(wireStopReason: string): Promise<string | undefined> {
    const events = await collect(
      translateResponseAnthropic(
        sse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_4"}}\n\n',
          `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"${wireStopReason}"}}\n\n`,
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );
    return messageStop(events)?.stop_reason;
  }

  it("takes the output-limit recovery when the reply hits the context window", async () => {
    expect(await stopReasonFor("model_context_window_exceeded")).toBe("length");
  });

  it("ends the turn on pause_turn and compaction", async () => {
    expect(await stopReasonFor("pause_turn")).toBe("stop");
    expect(await stopReasonFor("compaction")).toBe("stop");
  });

  it("finishes on message_stop without waiting for transport EOF", async () => {
    async function* source(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      await new Promise<never>(() => {});
    }

    const stream = translateResponseAnthropic(source())[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual({
      kind: "message_stop",
      stop_reason: "stop",
    });

    const completion = await Promise.race([
      stream.next(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
    ]);
    expect(completion).not.toBeNull();
    expect(completion?.done).toBe(true);
  });

  it("recovers a terminal tool input missing only its final closer", async () => {
    const events = await collect(
      translateResponseAnthropic(
        sse([
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_3"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_1","name":"Bash"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"printf ok\\""}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );

    expect(events.find((event) => event.kind === "tool_call_complete")).toEqual({
      kind: "tool_call_complete",
      id: "tool_1",
      name: "Bash",
      input: { command: "printf ok" },
    });
  });
});

describe("buildAnthropicMessages PDF blocks", () => {
  it("encodes a PDF tool result as a document block", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "pdf",
            content: [
              {
                type: "pdf",
                source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
                filename: "document.pdf",
                pageCount: 1,
                bytes: 3,
              },
            ],
          },
        ],
      },
    ];
    const ctx = { provider: "anthropic", model: "claude-opus-5-5" } as RequestContext;
    expect(buildAnthropicMessages(messages, ctx).out[0]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "pdf",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
          },
        ],
      },
    ]);
  });
});

describe("Anthropic system message positions", () => {
  type WireMessage = Parameters<typeof normalizeAnthropicSystemMessages>[0][number];
  const user: WireMessage = { role: "user", content: [{ type: "text", text: "the question" }] };
  const assistant: WireMessage = {
    role: "assistant",
    content: [{ type: "text", text: "the answer" }],
  };
  const guidance: WireMessage = {
    role: "system",
    content: [{ type: "text", text: "keep every instruction" }],
  };
  const framed = {
    type: "text",
    text: "<system-reminder>\nkeep every instruction\n</system-reminder>",
  };
  it.each([
    { label: "before an assistant", messages: [user, guidance, assistant] },
    { label: "at the end", messages: [user, guidance] },
  ])("preserves a valid textual system $label without rewriting its content", ({ messages }) => {
    const input = [...messages];
    expect(normalizeAnthropicSystemMessages(input)).toBe(input);
  });

  it("merges an invalid system into its adjacent user turn at the original text position", () => {
    const followup: WireMessage = {
      role: "user",
      content: [{ type: "text", text: "then return data" }],
    };
    const messages = [user, guidance, followup];
    const snapshot = structuredClone(messages);
    const normalized = normalizeAnthropicSystemMessages(messages);
    expect(normalized).toEqual([
      { role: "user", content: [...user.content, framed, ...followup.content] },
    ]);
    expect(messages).toEqual(snapshot);
    expect(normalizeAnthropicSystemMessages(normalized)).toBe(normalized);
  });

  it.each([
    { label: "plain assistant", previous: assistant },
    {
      label: "assistant tool call",
      previous: {
        role: "assistant",
        content: [{ type: "tool_use", id: "call", name: "Read", input: {} }],
      } satisfies WireMessage,
    },
  ])("demotes a system after a $label even when it precedes an assistant or ends the array", ({
    previous,
  }) => {
    expect(normalizeAnthropicSystemMessages([previous, guidance, assistant])).toEqual([
      previous,
      { role: "user", content: [framed] },
      assistant,
    ]);
    expect(normalizeAnthropicSystemMessages([previous, guidance])).toEqual([
      previous,
      { role: "user", content: [framed] },
    ]);
  });

  it("accepts an assistant ending in a supported server tool result as a predecessor", () => {
    const serverReply: WireMessage = {
      role: "assistant",
      content: [{ type: "web_search_tool_result", content: [] }],
    };
    const messages = [serverReply, guidance, assistant];
    expect(normalizeAnthropicSystemMessages(messages)).toBe(messages);
    expect(normalizeAnthropicSystemMessages([serverReply, guidance])).toEqual([
      serverReply,
      guidance,
    ]);
  });

  it("combines adjacent systems before checking their final successor", () => {
    const second: WireMessage = {
      role: "system",
      content: [{ type: "text", text: "second instruction" }],
    };
    const third: WireMessage = {
      role: "system",
      content: [{ type: "text", text: "third instruction" }],
    };
    expect(normalizeAnthropicSystemMessages([user, guidance, second, third, assistant])).toEqual([
      user,
      { role: "system", content: [...guidance.content, ...second.content, ...third.content] },
      assistant,
    ]);
    expect(normalizeAnthropicSystemMessages([user, guidance, second, third, user])).toEqual([
      {
        role: "user",
        content: [
          ...user.content,
          framed,
          { type: "text", text: "<system-reminder>\nsecond instruction\n</system-reminder>" },
          { type: "text", text: "<system-reminder>\nthird instruction\n</system-reminder>" },
          ...user.content,
        ],
      },
    ]);
  });

  it("keeps an existing reminder envelope and its cache metadata intact", () => {
    const block = { ...framed, cache_control: { type: "ephemeral", ttl: "1h" } };
    const messages: WireMessage[] = [user, { role: "system", content: [block] }, user];
    expect(normalizeAnthropicSystemMessages(messages)[0]?.content).toEqual([
      ...user.content,
      block,
      ...user.content,
    ]);
  });

  it("keeps tool results first when folding into the following user turn", () => {
    const toolResult = { type: "tool_result", tool_use_id: "call", content: "file contents" };
    const image = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "image" },
    };
    const messages: WireMessage[] = [
      assistant,
      guidance,
      { role: "user", content: [toolResult, ...user.content, image] },
    ];
    expect(normalizeAnthropicSystemMessages(messages)).toEqual([
      assistant,
      { role: "user", content: [toolResult, framed, ...user.content, image] },
    ]);
  });

  const ctx: RequestContext = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    sessionId: "system-position-test",
    cwd: process.cwd(),
    permissionMode: "default",
    effort: "high",
  };

  it("validates the positions after an empty translated assistant is removed", () => {
    const messages: Message[] = [
      { role: "system", content: [{ type: "text", text: "root instructions" }] },
      { role: "user", content: [{ type: "text", text: "the question" }] },
      { role: "system", content: [{ type: "text", text: "keep every instruction" }] },
      { role: "assistant", content: [{ type: "thinking", text: "unsigned reasoning" }] },
      { role: "user", content: [{ type: "text", text: "then return data" }] },
    ];
    expect(translateRequestAnthropic(ctx, messages, [])).toMatchObject({
      system: [{ type: "text", text: "root instructions" }],
      messages: [
        {
          role: "user",
          content: [...user.content, framed, { type: "text", text: "then return data" }],
        },
      ],
    });
  });

  it("coalesces adjacent user messages even when no system message moves", () => {
    const adjacent: Message[] = [
      { role: "system", content: [{ type: "text", text: "root instructions" }] },
      { role: "user", content: [{ type: "text", text: "first user block" }] },
      { role: "user", content: [{ type: "text", text: "second user block" }] },
    ];
    const body = translateRequestAnthropic(ctx, adjacent, []) as {
      messages: Array<{ role: string }>;
    };
    expect(body.messages.map((m) => m.role)).toEqual(["user"]);
  });

  describe("compacted named subagent with rehydration, structured output, and availability notice", () => {
    const tempDirs: string[] = [];
    const forkScopes: string[] = [];
    const deferredToolName = "mcp__fixture__deferred_lookup";

    afterEach(() => {
      providers.removeOverride("anthropic");
      tools.unregister(deferredToolName);
      for (const scope of forkScopes.splice(0)) clearReadStateForScope(scope);
      for (const dir of tempDirs.splice(0)) removeScratch(dir);
    });

    it("sends a single user message followed by system turns, never system before user", async () => {
      const baseAnthropic = providers.get("anthropic");
      const summary =
        "Compacted summary preserving all edits, decisions, and next steps for continuation.";
      providers.register({
        ...baseAnthropic,
        startStreamAttempt: () => ({
          events: (async function* () {
            yield { kind: "text_delta", text: summary };
            yield { kind: "message_stop", stop_reason: "stop" };
          })(),
          abort: () => {},
        }),
      });
      tools.register({
        schema: {
          name: deferredToolName,
          description: "Fixture deferred tool for availability notice testing.",
          inputSchema: { type: "object", properties: {} },
        },
        run: async (call) => ({ tool_use_id: call.id, content: "ok" }),
      });

      const cwd = mkdtempSync(join(tmpdir(), "anthropic-compact-fork-"));
      tempDirs.push(cwd);
      const filePath = join(cwd, "rehydrated.ts");
      writeFileSync(filePath, "export const rehydrated = true;\n");
      const forkId = `anthropic-compact-fork-${crypto.randomUUID()}`;
      forkScopes.push(forkId);
      readSetInsert(forkId, filePath);

      const forkCtx: RequestContext = {
        ...ctx,
        cwd,
        sessionId: `anthropic-compact-session-${crypto.randomUUID()}`,
      };
      const fork: Message[] = [
        { role: "system", content: [{ type: "text", text: "Named subagent instructions." }] },
        { role: "user", content: [{ type: "text", text: "Work on the task." }] },
      ];

      const outcome = await compactFork(fork, forkCtx, [], {
        harness: null,
        forkId,
        needsStructuredOutput: true,
      });
      expect(outcome).toBe("compacted");
      expect(fork.map((m) => m.role)).toEqual(["system", "user"]);

      const spec: ForkSpec = {
        ctx: forkCtx,
        name: "Named Subagent",
        body: "Named subagent instructions.",
        allowSet: null,
        prompt: "Work on the task.",
        forkId,
      };
      const notice = announceForkAvailability(fork, forkCtx, spec, [
        { name: "ToolSearch", description: "Search tools", input_schema: { type: "object" } },
      ]);
      expect(notice).not.toBeNull();

      const body = translateRequestAnthropic(forkCtx, fork, []) as {
        messages: Array<{ role: string }>;
      };
      expect(body.messages.length).toBeGreaterThanOrEqual(2);
      for (let i = 0; i < body.messages.length - 1; i += 1) {
        if (body.messages[i]?.role === "system") {
          expect(body.messages[i + 1]?.role).not.toBe("user");
        }
      }
      expect(body.messages[0]?.role).toBe("user");
      expect(body.messages[1]?.role).toBe("system");
    });
  });
});

describe("side-question cache anchor", () => {
  const ctx: RequestContext = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    sessionId: "s-1",
    cwd: "/tmp",
    cacheRole: "side-question",
  } as RequestContext;

  const conversation: Message[] = [
    { role: "user", content: [{ type: "text", text: "first ask" }] },
    { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>side question</system-reminder>\n\nthe question" },
      ],
    },
  ];

  type WireBody = {
    messages: { role: string; content: { cache_control?: { type: string; ttl?: string } }[] }[];
  };

  it("moves the breakpoint off the question onto the shared-prefix end, plain ephemeral", () => {
    const body = translateRequestAnthropic(ctx, conversation, []) as WireBody;
    const contents = body.messages.map((m) =>
      Array.isArray(m.content)
        ? m.content.flatMap((b) => (b.cache_control ? [b.cache_control] : []))
        : [],
    );
    expect(contents.at(-1)).toEqual([]);
    expect(contents.at(-2)).toEqual([{ type: "ephemeral" }]);
  });

  it("withholds the extended-ttl beta from side questions", () => {
    expect(requestQualifiesForExtendedCacheTtl(ctx)).toBe(false);
    expect(
      requestQualifiesForExtendedCacheTtl({
        ...ctx,
        cacheRole: undefined,
      } as unknown as RequestContext),
    ).toBe(true);
  });
});

describe("tool_use input on the wire", () => {
  it("replays arguments the model streamed as malformed JSON as an empty object", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Read",
            input: '{"file_path": "/tmp/a.ts", "offset": 122, 135}',
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "invalid input" }],
      },
    ];
    const ctx = { provider: "anthropic", model: "claude-sonnet-5" } as RequestContext;
    const [assistant] = buildAnthropicMessages(messages, ctx).out;
    expect(assistant?.content).toEqual([
      { type: "tool_use", id: "toolu_1", name: "Read", input: {}, caller: { type: "direct" } },
    ]);
  });
});

describe("streamed tool arguments", () => {
  it("records malformed arguments as an empty object", async () => {
    const events = await collect(
      translateResponseAnthropic(
        sse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Read"}}\n\n',
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify('{"file_path": "/a.ts", "offset": 122, 135}')}}}\n\n`,
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      ),
    );
    const complete = events.find((e) => e.kind === "tool_call_complete");
    expect(complete).toMatchObject({ id: "toolu_1", name: "Read", input: {} });
  });
});
