import { afterEach, describe, expect, it } from "bun:test";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { askSideQuestion } from "@/engine/queue/runtime/side-question.ts";
import { clearAssembledTurn, setAssembledTurn } from "@/engine/translator/assembled.ts";
import { clearSessionOpening } from "@/engine/translator/opening.ts";
import type { ProviderToolDeclaration } from "@/engine/translator/types.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();

interface CapturedRequest {
  ctx: RequestContext;
  messages: Message[];
  tools: unknown[];
}

function hasToolNamed(tools: readonly unknown[], name: string): boolean {
  return tools.some(
    (tool) =>
      typeof tool === "object" &&
      tool !== null &&
      "name" in tool &&
      (tool as { name?: unknown }).name === name,
  );
}

function registerCapturingProvider(events: readonly ProviderEvent[]): {
  captured: CapturedRequest[];
} {
  const captured: CapturedRequest[] = [];
  const base = providers.get("xai");
  const fake: Provider = {
    ...base,
    id: "xai",
    translateRequest: (ctx, messages, tools) => {
      captured.push({ ctx, messages, tools });
      return base.translateRequest(ctx, messages, tools);
    },
    startStreamAttempt: () => ({
      events: (async function* () {
        yield { kind: "message_start", id: "msg-side-1" };
        yield* events;
      })(),
      abort: () => {},
    }),
  };
  providers.register(fake);
  return { captured };
}

function testContext(signal: AbortSignal): RequestContext {
  return {
    provider: "xai",
    model: "grok-4.6",
    effort: null,
    fastMode: false,
    permissionMode: "default",
    sessionId: "sess-side-test",
    cwd: "/placeholder/workspace",
    abortSignal: signal,
  };
}

const TEST_CONFIG = {
  defaultProvider: "xai",
  defaultModel: "grok-4.6",
} as unknown as UserConfig;

const PARENT_MESSAGES: readonly Message[] = [
  { role: "user", content: [{ type: "text", text: "Refactor the parser module." }] },
  { role: "assistant", content: [{ type: "text", text: "Starting on the parser now." }] },
];

afterEach(() => {
  clearAssembledTurn("sess-side-test");
  clearSessionOpening("sess-side-test");
  providers.removeOverride("xai");
});

describe("askSideQuestion", () => {
  it("puts the /btw reminder before the question", async () => {
    const { captured } = registerCapturingProvider([
      { kind: "text_delta", text: "It is in src/parser.ts." },
      { kind: "message_stop", stop_reason: "stop" },
    ]);
    const controller = new AbortController();

    const result = await askSideQuestion({
      question: "Which file are you editing?",
      ctx: testContext(controller.signal),
      parentSessionId: "sess-side-test",
      parentMessages: PARENT_MESSAGES,
      config: TEST_CONFIG,
      history: [],
      signal: controller.signal,
    });

    expect(result.response).toBe("It is in src/parser.ts.");
    expect(result.synthetic).toBe(false);
    expect(result.aborted).toBe(false);
    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.ctx.cacheRole).toBe("side-question");
    const lastUser = req.messages.at(-1);
    expect(lastUser?.role).toBe("user");
    const lastText = lastUser?.content.find((block) => block.type === "text");
    expect(lastText?.type === "text" && lastText.text).toContain(
      "<system-reminder>This is a side question from the user.",
    );
    expect(lastText?.type === "text" && lastText.text).toEndWith("\n\nWhich file are you editing?");
  });

  it("drops text streamed before a stream_reset and marks tool-call-only replies as synthetic", async () => {
    registerCapturingProvider([
      { kind: "text_delta", text: "partial" },
      { kind: "stream_reset", reason: "retry", attempt: 2 },
      { kind: "tool_call_complete", id: "call-1", name: "Read", input: { file_path: "a.ts" } },
      { kind: "message_stop", stop_reason: "tool_use" },
    ]);
    const controller = new AbortController();

    const result = await askSideQuestion({
      question: "Read a.ts",
      ctx: testContext(controller.signal),
      parentSessionId: "sess-side-test",
      parentMessages: PARENT_MESSAGES,
      config: TEST_CONFIG,
      history: [],
      signal: controller.signal,
    });

    expect(result.synthetic).toBe(true);
    expect(result.response).toContain("Read");
  });

  it("assembles fresh when the saved parent harness is for a different provider or model", async () => {
    const { captured } = registerCapturingProvider([
      { kind: "text_delta", text: "Fresh route answer." },
      { kind: "message_stop", stop_reason: "stop" },
    ]);
    const sentinelTools: ProviderToolDeclaration[] = [
      {
        name: "SentinelSavedRouteTool",
        description: "Only present on the saved harness",
        input_schema: { type: "object" },
      },
    ];
    const sentinelHarness = {
      layers: [{ name: "sentinel", body: "SENTINEL_SAVED_SYSTEM_PROMPT" }],
      combined: "SENTINEL_SAVED_SYSTEM_PROMPT",
      systemBlocks: [{ text: "SENTINEL_SAVED_SYSTEM_PROMPT" }],
      userPrepend: [],
      midSystemPromotion: "off" as const,
    };
    setAssembledTurn("sess-side-test", {
      harness: sentinelHarness,
      tools: sentinelTools,
      route: { provider: "anthropic", model: "claude-opus-4-6" },
    });

    const controller = new AbortController();
    const result = await askSideQuestion({
      question: "Which route ran?",
      ctx: testContext(controller.signal),
      parentSessionId: "sess-side-test",
      parentMessages: PARENT_MESSAGES,
      config: TEST_CONFIG,
      history: [],
      signal: controller.signal,
    });

    expect(result.response).toBe("Fresh route answer.");
    expect(captured).toHaveLength(1);
    expect(hasToolNamed(captured[0]!.tools, "SentinelSavedRouteTool")).toBe(false);

    // Same provider, different model must also assemble fresh.
    setAssembledTurn("sess-side-test", {
      harness: sentinelHarness,
      tools: sentinelTools,
      route: { provider: "xai", model: "grok-4.7" },
    });
    await askSideQuestion({
      question: "Different model?",
      ctx: testContext(controller.signal),
      parentSessionId: "sess-side-test",
      parentMessages: PARENT_MESSAGES,
      config: TEST_CONFIG,
      history: [],
      signal: controller.signal,
    });
    expect(captured).toHaveLength(2);
    expect(hasToolNamed(captured[1]!.tools, "SentinelSavedRouteTool")).toBe(false);

    // Matching provider and model reuses the saved harness.
    setAssembledTurn("sess-side-test", {
      harness: sentinelHarness,
      tools: sentinelTools,
      route: { provider: "xai", model: "grok-4.6" },
    });
    await askSideQuestion({
      question: "Matching route?",
      ctx: testContext(controller.signal),
      parentSessionId: "sess-side-test",
      parentMessages: PARENT_MESSAGES,
      config: TEST_CONFIG,
      history: [],
      signal: controller.signal,
    });
    expect(captured).toHaveLength(3);
    expect(hasToolNamed(captured[2]!.tools, "SentinelSavedRouteTool")).toBe(true);
  });

  it("surfaces the quota_exhausted message as result.error", async () => {
    const rateLimitMessage =
      "This request would exceed your account's rate limit. Please try again later.";
    registerCapturingProvider([
      {
        kind: "quota_exhausted",
        provider: "xai",
        model: "grok-4.6",
        resetEpochMs: null,
        message: rateLimitMessage,
      },
    ]);
    const controller = new AbortController();

    const result = await askSideQuestion({
      question: "Will this hit rate limit?",
      ctx: testContext(controller.signal),
      parentSessionId: "sess-side-test",
      parentMessages: PARENT_MESSAGES,
      config: TEST_CONFIG,
      history: [],
      signal: controller.signal,
    });

    expect(result.response).toBeNull();
    expect(result.aborted).toBe(false);
    expect(result.error).toBe(rateLimitMessage);
  });
});
