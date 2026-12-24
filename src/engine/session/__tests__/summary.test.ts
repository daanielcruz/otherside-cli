import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProvider } from "@/engine/contract/build.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { config as anthropicConfig } from "@/engine/providers/anthropic/config.ts";
import { maxOutputTokensForModel } from "@/engine/providers/anthropic/envelope.ts";
import { config as codexConfig } from "@/engine/providers/codex/config.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  BRIEF_COMPACT_SUMMARY_PROMPT,
  buildCompactSummaryPrompt,
} from "@/harness/routines/compact/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  clampSummaryRequest,
  dropImageBlocksFromMessages,
  summarizeConversation,
} from "../compact/summary.ts";

type StreamOutcome = Error | ProviderEvent[];

const TEST_PROVIDER = "summary-retry-test" as RequestContext["provider"];
const SUCCESS_EVENTS: ProviderEvent[] = [
  { kind: "text_delta", text: "A useful compacted summary." },
  { kind: "message_stop", stop_reason: "stop" },
];

let outcomes: StreamOutcome[] = [];
let translateFailures: Error[] = [];
let streamCalls = 0;
let onStream: ((index: number) => void) | undefined;
let sentHistories: Message[][] = [];
const directories: string[] = [];

afterEach(() => {
  providers.removeOverride(TEST_PROVIDER);
  for (const directory of directories.splice(0)) removeScratch(directory);
});

const fakeProvider = {
  id: TEST_PROVIDER,
  label: "Summary Retry Test",
  shortKey: "summary-retry-test",
  promptAdapter: () => ({}),
  composeMessages: (_harness: unknown, history: Message[]) => history,
  translateRequest: (_ctx: RequestContext, history: Message[]) => {
    sentHistories.push(history);
    const failure = translateFailures.shift();
    if (failure) throw failure;
    return { model: "summary-retry-model" };
  },
  startStreamAttempt: () => {
    const index = streamCalls;
    streamCalls += 1;
    onStream?.(index);
    const outcome = outcomes[index];
    return {
      events: (async function* () {
        if (outcome instanceof Error) throw outcome;
        if (outcome !== undefined) yield* outcome;
      })(),
      abort: () => {},
    };
  },
  recoverableError: (err: unknown) => ({
    kind: "fail",
    reason: err instanceof Error ? err.message : String(err),
  }),
} as unknown as Provider;

function ctx(signal?: AbortSignal): RequestContext {
  const cwd = mkdtempSync(join(tmpdir(), "summary-retry-test-"));
  directories.push(cwd);
  return {
    provider: TEST_PROVIDER,
    model: "summary-retry-model",
    effort: null,
    permissionMode: "default",
    sessionId: "summary-retry-session",
    cwd,
    ...(signal ? { abortSignal: signal } : {}),
  };
}

function messages(): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: "Please summarize this conversation." }] },
  ];
}

describe("clampSummaryRequest", () => {
  it("preserves opaque transport identity when no output cap is present", () => {
    class SessionRequest {
      readonly model = "fixture-model";
    }
    const request = new SessionRequest();
    const bindings = new WeakMap<object, string>([[request, "fixture-session"]]);
    const clamped = clampSummaryRequest(request);
    expect(clamped).toBe(request);
    expect(clamped).toBeInstanceOf(SessionRequest);
    expect(bindings.get(clamped as SessionRequest)).toBe("fixture-session");
  });

  it("preserves a request already within the output cap", () => {
    const request = { max_tokens: 16_000 };
    expect(clampSummaryRequest(request)).toBe(request);
  });

  it("caps oversized output without mutating the request or thinking settings", () => {
    const request = { max_tokens: 128_000, thinking: { type: "adaptive" } };
    expect(clampSummaryRequest(request)).toEqual({
      max_tokens: 32_000,
      thinking: request.thinking,
    });
    expect(request.max_tokens).toBe(128_000);
  });
});

describe("summarizeConversation request", () => {
  const instructions = "Preserve test labels.";

  async function captureRequest(provider: Provider, model: string): Promise<unknown> {
    let sent: unknown;
    providers.register({
      ...provider,
      startStreamAttempt: (_ctx, body) => {
        sent = body;
        return {
          events: (async function* () {
            yield* SUCCESS_EVENTS;
          })(),
          abort: () => {},
        };
      },
    });
    try {
      const context: RequestContext = { ...ctx(), provider: provider.id, model, effort: "high" };
      await summarizeConversation(context, messages(), [], instructions, undefined, {
        layers: [],
        combined: "",
        systemBlocks: [],
        userPrepend: [],
        midSystemPromotion: "off",
      });
      return sent;
    } finally {
      providers.removeOverride(provider.id);
    }
  }

  it("sends Codex a brief text handoff in the user turn, not a compaction trigger", async () => {
    const codex = buildProvider(codexConfig);
    const body = await captureRequest(codex, codex.defaultModelId());
    const text = buildCompactSummaryPrompt(instructions, BRIEF_COMPACT_SUMMARY_PROMPT);
    expect(body).toHaveProperty(
      "input",
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: expect.arrayContaining([{ type: "input_text", text }]),
        }),
      ]),
    );
    expect(JSON.stringify(body)).not.toContain("compaction_trigger");
  });

  it("keeps the detailed prompt and Anthropic's model-specific output budget", async () => {
    for (const model of ["claude-opus-5-5", "claude-opus-4-6"]) {
      const body = await captureRequest(buildProvider(anthropicConfig), model);
      expect(body).toHaveProperty("max_tokens", maxOutputTokensForModel(model));
      expect(JSON.stringify(body)).toContain(
        JSON.stringify(buildCompactSummaryPrompt(instructions)),
      );
    }
  });

  it("still caps oversized requests from other providers", async () => {
    const translated = { max_tokens: 64_000, thinking: { type: "adaptive" } };
    const provider = { ...fakeProvider, translateRequest: () => translated };
    const body = await captureRequest(provider, "fixture-model");
    expect(body).toEqual({ ...translated, max_tokens: 32_000 });
    expect(translated.max_tokens).toBe(64_000);
  });
});

describe("summarizeConversation retry", () => {
  beforeEach(() => {
    outcomes = [];
    translateFailures = [];
    streamCalls = 0;
    onStream = undefined;
    sentHistories = [];
    providers.register(fakeProvider);
  });

  const screenshot = {
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png" as const, data: "AAAA" },
  };

  function conversationWithScreenshot(): Message[] {
    return [
      { role: "user", content: [{ type: "text", text: "Check the page." }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "s1.png" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool_result", tool_use_id: "read-1", content: [screenshot] }],
      },
      { role: "assistant", content: [{ type: "text", text: "The page is fine." }] },
      { role: "user", content: [{ type: "text", text: "And the second one?" }] },
    ];
  }

  it("asks for the summary over the conversation as its turns sent it, images included", async () => {
    outcomes = [SUCCESS_EVENTS];
    const conversation = conversationWithScreenshot();

    await summarizeConversation(ctx(), conversation, []);

    expect(sentHistories).toHaveLength(1);
    const contents = (history: Message[]) => history.slice(0, 4).map(({ content }) => content);
    expect(contents(sentHistories[0] ?? [])).toEqual(contents(conversation));
  });

  it.each([
    ["for being too long", new Error("prompt is too long: 1500 tokens > 1000 maximum")],
    ["for an image the service does not take", new Error("HTTP 400: image exceeds 5 MB maximum")],
    ["for its size in bytes", new Error("Request too large (max 32 MB).")],
    ["by a dropped connection", new Error("socket closed")],
  ])("names the images instead of sending them once a request is refused %s", async (_, refusal) => {
    outcomes = [refusal, SUCCESS_EVENTS];

    const result = await summarizeConversation(ctx(), conversationWithScreenshot(), []);

    expect(result.summary).toBe("A useful compacted summary.");
    expect(result.droppedMessages).toBe(0);
    expect(sentHistories).toHaveLength(2);
    const retried = JSON.stringify(sentHistories[1]);
    expect(retried).not.toContain('"type":"image"');
    expect(retried).toContain("[image]");
    expect(retried).toContain("Check the page.");
  });

  it("leaves the images out without giving up a try at a shorter conversation", async () => {
    const tooLong = new Error("prompt is too long");
    outcomes = [tooLong, tooLong, tooLong, tooLong, SUCCESS_EVENTS];
    const rounds = Array.from({ length: 12 }, (_, round): Message[] => [
      { role: "user", content: [{ type: "text", text: `Question ${round}.` }] },
      { role: "assistant", content: [{ type: "text", text: `Answer ${round}.` }] },
    ]).flat();

    const result = await summarizeConversation(
      ctx(),
      [...conversationWithScreenshot().slice(0, 4), ...rounds, ...messages()],
      [],
    );

    expect(result.summary).toBe("A useful compacted summary.");
    expect(sentHistories).toHaveLength(5);
  });

  it("keeps the whole conversation when the service fails and is asked again", async () => {
    outcomes = [new Error("HTTP 529: overloaded"), SUCCESS_EVENTS];
    const conversation = Array.from({ length: 12 }, (_, round): Message[] => [
      { role: "user", content: [{ type: "text", text: `Question ${round}.` }] },
      { role: "assistant", content: [{ type: "text", text: `Answer ${round}.` }] },
    ]).flat();

    const result = await summarizeConversation(ctx(), [...conversation, ...messages()], []);

    expect(result.droppedMessages).toBe(0);
    expect(JSON.stringify(sentHistories.at(-1))).toContain("Question 0.");
  });

  it("retries once after a failed summary stream and returns the second success", async () => {
    outcomes = [[{ kind: "error", error: "temporary summary failure" }], SUCCESS_EVENTS];

    const result = await summarizeConversation(ctx(), messages(), []);

    expect(result.summary).toBe("A useful compacted summary.");
    expect(streamCalls).toBe(2);
  });

  it("propagates the second failure without changing its failure shape", async () => {
    translateFailures = [
      new TypeError("first translate failure"),
      new TypeError("second translate failure"),
    ];

    const err = await summarizeConversation(ctx(), messages(), []).catch((caught) => caught);

    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toBe("second translate failure");
    expect(streamCalls).toBe(0);
  });

  it("does not retry after cancellation aborts the first attempt", async () => {
    const controller = new AbortController();
    outcomes = [new Error("aborted"), SUCCESS_EVENTS];
    onStream = (index) => {
      if (index === 0) controller.abort();
    };

    const err = await summarizeConversation(ctx(controller.signal), messages(), []).catch(
      (caught) => caught,
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("aborted");
    expect(streamCalls).toBe(1);
  });
});

describe("summarizeConversation subagent harness, retries, and usage", () => {
  afterEach(() => {
    providers.removeOverride(TEST_PROVIDER);
    providers.removeOverride("anthropic");
  });

  it("skips composeMessages, keeps leading system across PTL head-trim retries, and preserves declared tool references", async () => {
    const captured: Message[][] = [];
    let composeCalled = false;
    let attempt = 0;
    const baseAnthropic = buildProvider(anthropicConfig);
    providers.register({
      ...baseAnthropic,
      composeMessages: () => {
        composeCalled = true;
        throw new Error("composeMessages must not run when harness is null");
      },
      translateRequest: (_ctx: RequestContext, history: Message[]) => {
        captured.push(history);
        return { model: "claude-opus-4-6" };
      },
      startStreamAttempt: () => {
        const current = attempt;
        attempt += 1;
        return {
          events: (async function* () {
            if (current === 0) {
              throw new Error("prompt is too long: 1500 tokens > 1000 maximum");
            }
            yield* SUCCESS_EVENTS;
          })(),
          abort: () => {},
        };
      },
      recoverableError: () => ({ kind: "fail", reason: "no-retry" }),
    });

    const systemMsg: Message = {
      role: "system",
      content: [{ type: "text", text: "Subagent-specific system prompt." }],
    };
    const conversation: Message[] = [
      systemMsg,
      { role: "user", content: [{ type: "text", text: "First round request." }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "search-1", name: "ToolSearch", input: { query: "read" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "search-1",
            content: [
              { type: "tool_reference", tool_name: "AllowedTool" },
              { type: "tool_reference", tool_name: "ForbiddenTool" },
            ],
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Middle reply." }] },
      { role: "user", content: [{ type: "text", text: "Latest round request." }] },
    ];

    const result = await summarizeConversation(
      { ...ctx(), provider: "anthropic", model: "claude-opus-4-6" },
      conversation,
      [{ name: "AllowedTool", description: "Allowed", input_schema: { type: "object" } }],
      undefined,
      undefined,
      null,
    );

    expect(composeCalled).toBe(false);
    expect(result.summary).toBe("A useful compacted summary.");
    expect(result.droppedMessages).toBeGreaterThan(0);
    expect(captured.length).toBe(2);
    // Both the initial call and the PTL-trimmed retry keep the subagent system prompt at index 0.
    for (const sent of captured) {
      expect(sent[0]).toEqual(systemMsg);
    }
    expect(JSON.stringify(captured[0])).toContain('"tool_name":"AllowedTool"');
    expect(JSON.stringify(captured[0])).not.toContain('"tool_name":"ForbiddenTool"');
  });

  it("re-translates the request body on streamWithRetry recoverable retries", async () => {
    let translateCalls = 0;
    let streamIndex = 0;
    const bodies: number[] = [];
    providers.register({
      ...fakeProvider,
      translateRequest: () => {
        translateCalls += 1;
        return { model: "summary-retry-model", attempt: translateCalls };
      },
      startStreamAttempt: (_ctx, body) => {
        bodies.push((body as { attempt: number }).attempt);
        const current = streamIndex;
        streamIndex += 1;
        return {
          events: (async function* () {
            if (current === 0) throw new Error("stale encrypted reasoning");
            yield* SUCCESS_EVENTS;
          })(),
          abort: () => {},
        };
      },
      recoverableError: () => ({ kind: "retry", delayMs: 0, reason: "retry with fresh body" }),
    });

    const result = await summarizeConversation(ctx(), messages(), [], undefined, undefined, null);

    expect(result.summary).toBe("A useful compacted summary.");
    expect(translateCalls).toBe(2);
    expect(bodies).toEqual([1, 2]);
  });

  it("returns per-attempt usage and clears accumulated counters on stream_reset", async () => {
    let index = 0;
    providers.register({
      ...fakeProvider,
      startStreamAttempt: () => {
        const current = index;
        index += 1;
        return {
          events: (async function* () {
            if (current === 0) {
              yield {
                kind: "usage",
                inputTokens: 900,
                outputTokens: 90,
                thoughtTokens: 40,
                cacheCreationInputTokens: 100,
                cacheReadInputTokens: 200,
                contextTokens: 1000,
              };
              yield { kind: "stream_reset", reason: "retry", attempt: 1 };
              yield {
                kind: "usage",
                inputTokens: 120,
                outputTokens: 35,
                thoughtTokens: 5,
                cacheCreationInputTokens: 10,
                cacheReadInputTokens: 20,
                contextTokens: 155,
              };
              yield* SUCCESS_EVENTS;
            }
          })(),
          abort: () => {},
        };
      },
    });

    const result = await summarizeConversation(ctx(), messages(), [], undefined, undefined, null);

    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 35,
      thoughtTokens: 5,
      cacheCreationInputTokens: 10,
      cacheReadInputTokens: 20,
      contextTokens: 155,
    });
  });

  it("omits usage when no spend tokens were reported", async () => {
    outcomes = [SUCCESS_EVENTS];
    providers.register(fakeProvider);
    streamCalls = 0;

    const result = await summarizeConversation(ctx(), messages(), [], undefined, undefined, null);

    expect(result.usage).toBeUndefined();
  });
});

describe("dropImageBlocksFromMessages", () => {
  const image = {
    type: "image" as const,
    source: { type: "base64" as const, media_type: "image/png" as const, data: "AAAA" },
  };

  it("replaces images inside tool results as well as loose ones", () => {
    const dropped = dropImageBlocksFromMessages([
      { role: "user", content: [image, { type: "text", text: "look" }] },
      {
        role: "tool",
        content: [
          {
            type: "tool_result",
            tool_use_id: "read-1",
            content: [{ type: "text", text: "screenshot" }, image],
          },
        ],
      },
    ]);
    expect(JSON.stringify(dropped)).not.toContain('"type":"image"');
    expect(dropped[0]?.content[0]).toEqual({ type: "text", text: "[image]" });
    expect(dropped[1]?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "read-1",
      content: [
        { type: "text", text: "screenshot" },
        { type: "text", text: "[image]" },
      ],
    });
  });

  it("returns a message without images unchanged", () => {
    const message: Message = { role: "user", content: [{ type: "text", text: "hi" }] };
    expect(dropImageBlocksFromMessages([message])[0]).toBe(message);
  });
});
