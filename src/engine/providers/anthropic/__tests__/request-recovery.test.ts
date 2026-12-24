import { describe, expect, it } from "bun:test";
import { buildProvider } from "@/engine/contract/build.ts";
import type { RequestBuildOptions } from "@/engine/contract/types.ts";
import { fingerprint } from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { translateResponseAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { streamWithRetry } from "@/engine/transport/retry.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ctx = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  sessionId: "request-recovery-fixture",
  cwd: "/fixture",
  permissionMode: "default",
} as RequestContext;
const encoder = new TextEncoder();

function frame(type: string, data: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

function partial(closed: boolean, tool = false): string {
  return [
    frame("message_start", { message: { id: "msg_partial" } }),
    frame("content_block_start", {
      index: 0,
      content_block: tool
        ? { type: "tool_use", id: "call_once", name: "Probe", input: {} }
        : { type: "text", text: "" },
    }),
    frame("content_block_delta", {
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: '{"value":1}' }
        : { type: "text_delta", text: "Retained answer." },
    }),
    closed ? frame("content_block_stop", { index: 0 }) : "",
  ].join("");
}

async function* bytes(text: string): AsyncIterable<Uint8Array> {
  yield encoder.encode(text);
}

async function collect(stream: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const success = {
  id: "msg_json",
  type: "message",
  role: "assistant",
  model: ctx.model,
  content: [{ type: "text", text: "Recovered answer." }],
  stop_reason: "end_turn",
  usage: { input_tokens: 12, output_tokens: 4 },
};

const EAGER_TOOLS_NOTICE =
  "ToolSearch is no longer available. Tools listed earlier as deferred that are still available are declared in full: call them directly.";

function body(): Record<string, unknown> {
  return {
    model: ctx.model,
    stream: true,
    max_tokens: 100,
    thinking: { type: "adaptive", display: "summarized" },
    messages: [{ role: "user", content: "fixture submission" }],
  };
}

function runner(source: (request: Record<string, unknown>) => AsyncIterable<Uint8Array>) {
  const provider = buildProvider({
    ...config,
    stream: (_context, request) => source(request as Record<string, unknown>),
  });
  return {
    ...provider,
    recoverableError: (error: unknown, context: RequestContext, attempt?: number) => {
      const decision = provider.recoverableError(error, context, attempt);
      return decision.kind === "retry" ? { ...decision, delayMs: 0 } : decision;
    },
  };
}

function http(status: number, message: string): ProviderHttpError {
  return new ProviderHttpError({
    provider: "anthropic",
    status,
    body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
  });
}

const overload = frame("error", {
  error: { type: "overloaded_error", message: "fixture overload" },
});

describe("Anthropic completed output boundaries", () => {
  for (const cause of ["server", "connection", "eof"] as const) {
    it(`retains a completed answer and finalizes ${cause} without replay`, async () => {
      let requests = 0;
      const events = await collect(
        streamWithRetry(
          ctx,
          runner(async function* () {
            requests += 1;
            yield encoder.encode(partial(true));
            if (cause === "server") yield encoder.encode(overload);
            if (cause === "connection") throw new Error("ECONNRESET socket closed");
          }),
          body,
          { maxAttempts: 2 },
        ),
      );
      expect(requests).toBe(1);
      expect(events.filter((event) => event.kind === "text_delta")).toEqual([
        { kind: "text_delta", text: "Retained answer." },
      ]);
      expect(events.some((event) => event.kind === "stream_reset")).toBe(false);
      const diagnostic = events.find((event) => event.kind === "error");
      expect(diagnostic).toMatchObject({
        meta: { truncatedAfterOutput: true, retryable: false },
      });
      const detail =
        cause === "server"
          ? "Server error mid-response"
          : cause === "connection"
            ? "Connection lost mid-response"
            : "Part of the response never arrived";
      expect(diagnostic?.meta?.displayText).toBe(
        `API Error: ${detail}. The response above may be incomplete.`,
      );
      expect(events.some((event) => event.kind === "message_stop")).toBe(true);
    });
  }

  it("does not replay a completed tool call after transport failure", async () => {
    let requests = 0;
    const events = await collect(
      streamWithRetry(
        ctx,
        runner(async function* () {
          requests += 1;
          yield encoder.encode(partial(true, true));
          yield encoder.encode(overload);
        }),
        body,
        { maxAttempts: 2 },
      ),
    );
    expect(requests).toBe(1);
    expect(events.filter((event) => event.kind === "tool_call_complete")).toHaveLength(1);
    expect(events.some((event) => event.kind === "stream_reset")).toBe(false);
    expect(
      events.find((event) => event.kind === "error")?.meta?.truncatedAfterOutput,
    ).toBeUndefined();
  });

  it("does not replay after a consumer has already dispatched the streamed tool", async () => {
    let requests = 0;
    let executions = 0;
    const provider = runner(async function* () {
      requests += 1;
      yield encoder.encode(partial(true, true));
      expect(executions).toBe(1);
      yield encoder.encode(overload);
    });
    for await (const event of streamWithRetry(ctx, provider, body, { maxAttempts: 2 })) {
      if (event.kind === "tool_call_complete") executions += 1;
    }
    expect(executions).toBe(1);
    expect(requests).toBe(1);
  });

  it("finalizes completed output when the outer content watchdog expires", async () => {
    const provider = buildProvider({
      ...config,
      contentIdleTimeoutMs: 5,
      stream: async function* () {
        yield encoder.encode(partial(true));
        await new Promise<never>(() => {});
      },
    });
    const events = await collect(streamWithRetry(ctx, provider, body, { maxAttempts: 1 }));
    expect(events.filter((event) => event.kind === "text_delta")).toHaveLength(1);
    expect(events.some((event) => event.kind === "stream_reset")).toBe(false);
    expect(events.find((event) => event.kind === "error")?.meta?.displayText).toBe(
      "API Error: The response stopped arriving. The response above may be incomplete.",
    );
  });

  it("accepts a complete message_delta even when message_stop is lost", async () => {
    const events = await collect(
      translateResponseAnthropic(
        bytes(partial(true) + frame("message_delta", { delta: { stop_reason: "end_turn" } })),
      ),
    );
    expect(events.at(-1)).toMatchObject({ kind: "message_stop", stop_reason: "stop" });
    expect(events.some((event) => event.kind === "error")).toBe(false);
  });
});

describe("Anthropic same-model wire recovery", () => {
  for (const detail of ["HTTP 401 from /v1/messages: run login", "self signed certificate"]) {
    it(`does not turn a local terminal failure into a wire-mode fallback: ${detail}`, async () => {
      let requests = 0;
      const events = await collect(
        streamWithRetry(
          ctx,
          runner(() => {
            requests += 1;
            throw new Error(detail);
          }),
          body,
          { maxAttempts: 2 },
        ),
      );
      expect(requests).toBe(1);
      expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
    });
  }

  for (const cause of ["server", "connection", "not-found"] as const) {
    it(`recovers ${cause} before completed output with non-streaming JSON`, async () => {
      const sent: Record<string, unknown>[] = [];
      const events = await collect(
        streamWithRetry(
          ctx,
          runner(async function* (request) {
            sent.push(structuredClone(request));
            if (request.stream === false) {
              yield encoder.encode(JSON.stringify(success));
              return;
            }
            if (cause === "not-found") throw http(404, "model: fixture-missing");
            yield encoder.encode(partial(false));
            if (cause === "server") yield encoder.encode(overload);
            else throw new Error("ECONNRESET socket closed");
          }),
          body,
          { maxAttempts: 3 },
        ),
      );
      expect(sent.map((request) => request.stream)).toEqual(
        cause === "connection" ? [true, true, true, false] : [true, false],
      );
      expect(sent.every((request) => request.model === ctx.model)).toBe(true);
      expect(
        sent.every(
          (request) => JSON.stringify(request.messages) === JSON.stringify(body().messages),
        ),
      ).toBe(true);
      expect(events.filter((event) => event.kind === "error")).toHaveLength(0);
      expect(events.filter((event) => event.kind === "text_delta").at(-1)).toEqual({
        kind: "text_delta",
        text: "Recovered answer.",
      });
      expect(events.at(-1)).toMatchObject({ kind: "message_stop", stop_reason: "stop" });
      if (cause !== "not-found")
        expect(events.filter((event) => event.kind === "stream_reset")).toHaveLength(
          cause === "connection" ? 3 : 1,
        );
    });
  }

  it("normalizes JSON thinking, tool input, usage and stop reason", async () => {
    const events = await collect(
      streamWithRetry(
        ctx,
        runner(async function* (request) {
          if (request.stream !== false) throw http(404, "model: fixture-missing");
          yield encoder.encode(
            JSON.stringify({
              ...success,
              content: [
                { type: "thinking", thinking: "Fixture reasoning", signature: "fixture-signature" },
                { type: "text", text: "Using a tool." },
                { type: "tool_use", id: "json_call", name: "Probe", input: { value: 2 } },
              ],
              usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 7 },
              stop_reason: "tool_use",
            }),
          );
        }),
        body,
      ),
    );
    expect(events).toContainEqual({ kind: "thinking_delta", text: "Fixture reasoning" });
    expect(events).toContainEqual({ kind: "thinking_signature", signature: "fixture-signature" });
    expect(events).toContainEqual({
      kind: "tool_call_complete",
      id: "json_call",
      name: "Probe",
      input: { value: 2 },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "usage",
        inputTokens: 12,
        outputTokens: 4,
        cacheReadInputTokens: 7,
      }),
    );
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
  });

  it("gives the JSON request its own bounded retry ledger after connection exhaustion", async () => {
    const sent: unknown[] = [];
    let jsonAttempts = 0;
    const events = await collect(
      streamWithRetry(
        ctx,
        runner(async function* (request) {
          sent.push(request.stream);
          if (request.stream !== false) throw new Error("ECONNRESET socket closed");
          jsonAttempts += 1;
          if (jsonAttempts === 1) throw http(500, "fixture server error");
          yield encoder.encode(JSON.stringify(success));
        }),
        body,
        { maxAttempts: 2 },
      ),
    );
    expect(sent).toEqual([true, true, false, false]);
    expect(events.filter((event) => event.kind === "error")).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ kind: "message_stop" });
  });

  it("does not fall back again after the JSON request is refused", async () => {
    const sent: unknown[] = [];
    const events = await collect(
      streamWithRetry(
        ctx,
        runner((request) => {
          sent.push(request.stream);
          throw http(404, "model: fixture-missing");
        }),
        body,
      ),
    );
    expect(sent).toEqual([true, false]);
    expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
  });

  it("never treats malformed JSON as a successful empty response", async () => {
    const events = await collect(
      streamWithRetry(
        ctx,
        runner(async function* (request) {
          if (request.stream !== false) throw http(404, "model: fixture-missing");
          yield encoder.encode('{"type":"message","content":');
        }),
        body,
      ),
    );
    expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
    expect(events.some((event) => event.kind === "message_stop")).toBe(false);
  });
});

describe("Anthropic request-local capability repair", () => {
  it("rebuilds the full eager tool roster and updates request-local availability instructions", async () => {
    const sent: Record<string, unknown>[] = [];
    const optionsSeen: Array<boolean | undefined> = [];
    const provider = runner(async function* (request) {
      sent.push(structuredClone(request));
      if ((request.tools as Record<string, unknown>[]).some((tool) => tool.defer_loading))
        throw http(400, "fixture invalid request");
      yield* bytes(frame("message_stop"));
    });
    const build = (options?: RequestBuildOptions): Record<string, unknown> => {
      optionsSeen.push(options?.eagerTools);
      return {
        ...body(),
        tools: options?.eagerTools
          ? [{ name: "Probe", input_schema: { type: "object" } }]
          : [{ name: "ToolSearch" }, { name: "DeferredToolPlaceholder", defer_loading: true }],
      };
    };
    await collect(streamWithRetry(ctx, provider, build));
    expect(optionsSeen).toEqual([undefined, true]);
    expect(sent[1]?.tools).toEqual([{ name: "Probe", input_schema: { type: "object" } }]);
    expect(sent[1]?.messages).toEqual([
      {
        role: "user",
        content: `fixture submission\n\n${EAGER_TOOLS_NOTICE}`,
      },
    ]);
    expect(JSON.stringify(build().messages)).not.toContain("declared in full");
  });

  it("joins the notice into a closing system message's last text block", async () => {
    const sent: Record<string, unknown>[] = [];
    const provider = runner(async function* (request) {
      sent.push(structuredClone(request));
      if ((request.tools as Record<string, unknown>[]).some((tool) => tool.defer_loading))
        throw http(400, "fixture invalid request");
      yield* bytes(frame("message_stop"));
    });
    const build = (options?: RequestBuildOptions): Record<string, unknown> => ({
      ...body(),
      messages: [
        { role: "user", content: "fixture submission" },
        { role: "system", content: [{ type: "text", text: "fixture availability notice" }] },
      ],
      tools: options?.eagerTools
        ? [{ name: "Probe", input_schema: { type: "object" } }]
        : [{ name: "ToolSearch" }, { name: "DeferredToolPlaceholder", defer_loading: true }],
    });
    await collect(streamWithRetry(ctx, provider, build));
    expect((sent[1]?.messages as unknown[]).at(-1)).toEqual({
      role: "system",
      content: [{ type: "text", text: `fixture availability notice\n\n${EAGER_TOOLS_NOTICE}` }],
    });
  });

  it("bounds display and deferred repairs independently without spending the retry budget", async () => {
    const sent: Record<string, unknown>[] = [];
    const events = await collect(
      streamWithRetry(
        ctx,
        runner((request) => {
          sent.push(structuredClone(request));
          throw http(400, "thinking.display is unsupported");
        }),
        () => ({
          ...body(),
          tools: [{ name: "ToolSearch" }, { name: "Probe", defer_loading: true }],
        }),
        { maxAttempts: 1 },
      ),
    );
    expect(sent).toHaveLength(4);
    expect(sent.map((request) => (request.thinking as Record<string, unknown>).display)).toEqual([
      "summarized",
      undefined,
      "summarized",
      undefined,
    ]);
    expect(
      sent.map((request) =>
        (request.tools as Record<string, unknown>[]).some((tool) => tool.defer_loading),
      ),
    ).toEqual([true, true, false, false]);
    expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
    expect(events.some((event) => event.kind === "retry_status")).toBe(false);
  });

  it("does not remove the display default for an unattributed direct-route error", async () => {
    const sent: Record<string, unknown>[] = [];
    await collect(
      streamWithRetry(
        ctx,
        runner((request) => {
          sent.push(request);
          throw http(400, "fixture invalid request");
        }),
        body,
      ),
    );
    expect(sent).toHaveLength(1);
    expect((sent[0]?.thinking as Record<string, unknown>).display).toBe("summarized");
  });
  it("drops only a refused display field and keeps thinking enabled on a private copy", async () => {
    const original = body();
    const sent: Record<string, unknown>[] = [];
    const events = await collect(
      streamWithRetry(
        ctx,
        runner(async function* (request) {
          sent.push(structuredClone(request));
          if ((request.thinking as Record<string, unknown>)?.display)
            throw http(400, "thinking.display is unsupported");
          yield* bytes(frame("message_stop"));
        }),
        () => original,
      ),
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.thinking).toEqual({ type: "adaptive" });
    expect(original.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(events.some((event) => event.kind === "retry_status")).toBe(false);
    expect(ctx.disableThinking).not.toBe(true);
  });

  it("does not probe an unsent display field or change the hidden-summary beta", async () => {
    const context = { ...ctx, showThinkingSummaries: false };
    const sent: Record<string, unknown>[] = [];
    await collect(
      streamWithRetry(
        context,
        runner((request) => {
          sent.push(structuredClone(request));
          throw http(400, "thinking.adaptive.display: Input should be valid");
        }),
        () => ({ ...body(), thinking: { type: "adaptive" } }),
      ),
    );
    expect(sent).toHaveLength(1);
    expect(fingerprint(context, sent[0]).extraHeaders["anthropic-beta"]).toContain(
      "redact-thinking-2026-02-12",
    );
    expect(context.showThinkingSummaries).toBe(false);
  });

  it("removes deferred declarations and their beta, preserving usable tool schemas", async () => {
    const original = {
      ...body(),
      tools: [
        { name: "ToolSearch", input_schema: { type: "object" } },
        { name: "DeferredToolPlaceholder", defer_loading: true, input_schema: { type: "object" } },
        {
          name: "Probe",
          defer_loading: true,
          input_schema: { type: "object", properties: { value: { type: "number" } } },
        },
      ],
    };
    const sent: Record<string, unknown>[] = [];
    const events = await collect(
      streamWithRetry(
        ctx,
        runner(async function* (request) {
          sent.push(structuredClone(request));
          if ((request.tools as Record<string, unknown>[]).some((tool) => tool.defer_loading))
            throw http(400, "fixture invalid request");
          yield* bytes(frame("message_stop"));
        }),
        () => original,
      ),
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]?.tools).toEqual([
      { name: "Probe", input_schema: original.tools[2]!.input_schema },
    ]);
    expect(fingerprint(ctx, sent[0]).extraHeaders["anthropic-beta"]).toContain(
      "advanced-tool-use-2025-11-20",
    );
    expect(fingerprint(ctx, sent[1]).extraHeaders["anthropic-beta"]).not.toContain(
      "advanced-tool-use-2025-11-20",
    );
    expect(original.tools[2]?.defer_loading).toBe(true);
    expect(events.some((event) => event.kind === "retry_status")).toBe(false);
  });

  for (const message of [
    "prompt is too long: 300000 tokens > 200000 maximum",
    "credit balance is too low",
    "messages.0.content must be a string",
  ]) {
    it(`does not probe unrelated attributed rejection: ${message}`, async () => {
      let requests = 0;
      await collect(
        streamWithRetry(
          ctx,
          runner(() => {
            requests += 1;
            throw http(400, message);
          }),
          () => ({
            ...body(),
            tools: [{ name: "ToolSearch" }, { name: "Probe", defer_loading: true }],
          }),
        ),
      );
      expect(requests).toBe(1);
    });
  }

  it("does not manufacture a repair when neither capability was sent", async () => {
    let requests = 0;
    const original = body();
    delete original.thinking;
    await collect(
      streamWithRetry(
        ctx,
        runner(() => {
          requests += 1;
          throw http(400, "fixture invalid request");
        }),
        () => original,
      ),
    );
    expect(requests).toBe(1);
  });

  it("starts a fresh capability ledger on the next request", async () => {
    const sent: unknown[] = [];
    const provider = runner(async function* (request) {
      const display = (request.thinking as Record<string, unknown>).display;
      sent.push(display);
      if (display) throw http(400, "thinking.display is unsupported");
      yield* bytes(frame("message_stop"));
    });
    await collect(streamWithRetry(ctx, provider, body));
    await collect(streamWithRetry(ctx, provider, body));
    expect(sent).toEqual(["summarized", undefined, "summarized", undefined]);
  });
});
