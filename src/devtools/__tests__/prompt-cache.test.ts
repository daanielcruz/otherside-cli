import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import {
  beginPromptCacheAttempt,
  finishPromptCacheAttempt,
  type PromptCacheDiagnosticRecord,
  recordPromptCacheEvent,
  resetPromptCacheDiagnosticsForTests,
  setPromptCacheDiagnosticSinkForTests,
} from "@/devtools/prompt-cache.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ENV_KEY = "OTHERSIDE_PROMPT_CACHE_DIAG";
const originalEnv = process.env[ENV_KEY];
const records: PromptCacheDiagnosticRecord[] = [];

beforeEach(() => {
  process.env[ENV_KEY] = "1";
  records.length = 0;
  resetPromptCacheDiagnosticsForTests();
  setPromptCacheDiagnosticSinkForTests((_sessionId, record) => records.push(record));
});

afterAll(() => {
  resetPromptCacheDiagnosticsForTests();
  if (originalEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = originalEnv;
});

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "fixture-model",
    effort: "high",
    permissionMode: "default",
    sessionId: "fixture-session",
    cwd: "/workspace/project",
    ...overrides,
  };
}

function requestBody(
  options: {
    messages?: string[];
    ttl?: "5m" | "1h";
    system?: string;
    toolDescription?: string;
    model?: string;
    secret?: string;
  } = {},
): Record<string, unknown> {
  const cacheControl =
    options.ttl === "5m" ? { type: "ephemeral" } : { type: "ephemeral", ttl: "1h" };
  const messages: Array<{
    role: string;
    content: Array<{
      type: string;
      text: string;
      cache_control?: typeof cacheControl;
    }>;
  }> = (options.messages ?? ["first-fixture-turn"]).map((text, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text }],
  }));
  const lastMessage = messages.at(-1);
  const lastBlock = lastMessage?.content[0];
  if (lastMessage?.role === "user" && lastBlock) {
    lastBlock.cache_control = cacheControl;
  }
  return {
    model: options.model ?? "fixture-model",
    max_tokens: 1024,
    system: [
      {
        type: "text",
        text: options.system ?? "stable-system-fixture",
        cache_control: cacheControl,
      },
    ],
    tools: [
      {
        name: "Read",
        description: options.toolDescription ?? "stable-tool-fixture",
        input_schema: { type: "object", properties: {} },
      },
      {
        name: "mcp__fixture_server__lookup",
        description: "external fixture",
        input_schema: { type: "object", properties: {} },
      },
    ],
    messages,
    metadata: { user_id: "opaque-fixture" },
    ...(options.secret === undefined ? {} : { authorization: options.secret }),
  };
}

function complete(options: {
  ctx?: RequestContext;
  body?: unknown;
  read?: number;
  creation?: number;
  input?: number;
  output?: number;
  nowMs: number;
  durationMs?: number;
  attempt?: number;
  resumed?: boolean;
  stopReason?: string;
  outcome?: "completed" | "transport_error" | "aborted";
}): PromptCacheDiagnosticRecord {
  const attempt = beginPromptCacheAttempt({
    ctx: options.ctx ?? context(),
    body: options.body ?? requestBody(),
    attempt: options.attempt ?? 1,
    resumed: options.resumed ?? false,
    nowMs: options.nowMs,
  });
  expect(attempt).not.toBeNull();
  recordPromptCacheEvent(attempt, {
    kind: "message_start",
    id: `msg-${options.nowMs}`,
    requestId: `req-${options.nowMs}`,
  });
  recordPromptCacheEvent(attempt, {
    kind: "usage",
    ...(options.input === undefined ? {} : { inputTokens: options.input }),
    ...(options.output === undefined ? {} : { outputTokens: options.output }),
    ...(options.creation === undefined ? {} : { cacheCreationInputTokens: options.creation }),
    ...(options.read === undefined ? {} : { cacheReadInputTokens: options.read }),
  });
  recordPromptCacheEvent(attempt, {
    kind: "message_stop",
    stop_reason: options.stopReason ?? "stop",
  });
  const finishedAtMs = options.nowMs + (options.durationMs ?? 0);
  finishPromptCacheAttempt(attempt, options.outcome ?? "completed", finishedAtMs);
  const record = records.at(-1);
  if (!record) throw new Error("missing prompt-cache diagnostic record");
  return record;
}

function establishAnthropicBaseline(nowMs = 1_000): PromptCacheDiagnosticRecord {
  return complete({ nowMs, read: 0, creation: 26_000, input: 4_000, output: 20 });
}

describe("prompt-cache diagnostics", () => {
  it("is fully inert by default", () => {
    delete process.env[ENV_KEY];
    const body = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("disabled diagnostics inspected the body");
        },
      },
    );

    expect(
      beginPromptCacheAttempt({
        ctx: context(),
        body,
        attempt: 1,
        resumed: false,
      }),
    ).toBeNull();
    expect(records).toHaveLength(0);
  });

  it("fails closed when an enabled request cannot be projected", () => {
    const body = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("fixture projection failure");
        },
      },
    );

    expect(
      beginPromptCacheAttempt({
        ctx: context(),
        body,
        attempt: 1,
        resumed: false,
      }),
    ).toBeNull();
    expect(records).toHaveLength(0);
  });

  it("logs title requests without comparing them to the main cache lineage", () => {
    const title = complete({
      ctx: context({ cacheRole: "title", requestRole: "title", agentic: false }),
      nowMs: 1_000,
      read: 0,
      creation: 26_000,
    });

    expect(title.classification).toBe("excluded");
    expect(title.reasonCodes).toEqual(["role_title"]);
    expect(title.role).toBe("title");
  });

  it("establishes a baseline and accepts a healthy Anthropic continuation", () => {
    const baseline = establishAnthropicBaseline();
    const healthy = complete({
      nowMs: 2_000,
      read: 26_000,
      creation: 4_500,
      body: requestBody({ messages: ["first-fixture-turn", "reply", "follow-up"] }),
    });

    expect(baseline.classification).toBe("baseline");
    expect(healthy.classification).toBe("healthy");
    expect(healthy.comparison.expectedCacheReadTokens).toBe(26_000);
    expect(healthy.comparison.commonMessagePrefix).toBe(1);
  });

  it("keeps creation by TTL across output deltas without counting it twice", () => {
    const attempt = beginPromptCacheAttempt({
      ctx: context(),
      body: requestBody(),
      attempt: 1,
      resumed: false,
      nowMs: 1_000,
    });
    recordPromptCacheEvent(attempt, {
      kind: "usage",
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 26_000,
      cacheCreation5mInputTokens: 6_000,
      cacheCreation1hInputTokens: 20_000,
    });
    recordPromptCacheEvent(attempt, { kind: "usage", outputTokens: 20 });
    recordPromptCacheEvent(attempt, { kind: "message_stop", stop_reason: "stop" });
    finishPromptCacheAttempt(attempt, "completed", 1_500);

    expect(records[0]?.response).toMatchObject({
      cacheCreationInputTokens: 26_000,
      cacheCreation5mInputTokens: 6_000,
      cacheCreation1hInputTokens: 20_000,
      outputTokens: 20,
    });
    const next = complete({ nowMs: 2_000, read: 26_000 });
    expect(next.comparison.expectedCacheReadTokens).toBe(26_000);
    expect(next.classification).toBe("healthy");
  });

  it("flags the observed Fable-shaped failed reuse", () => {
    establishAnthropicBaseline();
    const suspect = complete({
      nowMs: 2_000,
      read: 0,
      creation: 26_100,
      body: requestBody({ messages: ["first-fixture-turn", "reply", "follow-up"] }),
    });

    expect(suspect.classification).toBe("suspected_break");
    expect(suspect.reasonCodes).toEqual(["stable_prefix_cache_drop"]);
    expect(suspect.comparison.missingCacheReadTokens).toBe(26_000);
  });

  it("does not flag an exact 5% drop or an absolute drop below 2k", () => {
    complete({ nowMs: 1_000, read: 40_000, creation: 0 });
    const exactBoundary = complete({
      nowMs: 2_000,
      read: 38_000,
      body: requestBody({ messages: ["first-fixture-turn", "reply"] }),
    });
    expect(exactBoundary.classification).toBe("healthy");

    resetPromptCacheDiagnosticsForTests();
    setPromptCacheDiagnosticSinkForTests((_sessionId, record) => records.push(record));
    complete({ nowMs: 3_000, read: 30_000, creation: 0 });
    const smallDrop = complete({
      nowMs: 4_000,
      read: 28_001,
      body: requestBody({ messages: ["first-fixture-turn", "reply"] }),
    });
    expect(smallDrop.classification).toBe("healthy");
  });

  it("records the listed models so list changes can be counted", () => {
    const record = complete({
      nowMs: 1_000,
      body: requestBody({
        system:
          "Choose from # Available models for delegated calls.\n\n# Available models\nModels.\n\n## alpha\n### Default\n- alpha-one (Alpha One)\n\n## beta\n- beta-two\n\n# Next section",
      }),
      read: 0,
      creation: 26_000,
    });
    expect(record.request.availableModels).toEqual(["alpha/alpha-one", "beta/beta-two"]);
    expect(record.request.availableModelsHash).toMatch(/^[0-9a-f]+$/);
    expect(establishAnthropicBaseline(2_000).request.availableModelsHash).toBeNull();
  });

  it("explains changes to system, tools, model, and the message prefix", () => {
    const cases: Array<{
      reason: string;
      nextBody: Record<string, unknown>;
      nextContext?: RequestContext;
    }> = [
      {
        reason: "system_changed",
        nextBody: requestBody({ system: "changed-system-fixture" }),
      },
      {
        reason: "available_models_changed",
        nextBody: requestBody({
          system:
            "stable-system-fixture\n\n# Available models\n\n## fixture-provider\n- fixture-model-b",
        }),
      },
      {
        reason: "tools_changed",
        nextBody: requestBody({ toolDescription: "changed-tool-fixture" }),
      },
      {
        reason: "model_changed",
        nextBody: requestBody({ model: "fixture-model-b" }),
        nextContext: context({ model: "fixture-model-b" }),
      },
      {
        reason: "message_prefix_rewritten",
        nextBody: requestBody({ messages: ["replacement-summary-fixture"] }),
      },
    ];

    for (const testCase of cases) {
      resetPromptCacheDiagnosticsForTests();
      setPromptCacheDiagnosticSinkForTests((_sessionId, record) => records.push(record));
      establishAnthropicBaseline();
      const explained = complete({
        nowMs: 2_000,
        read: 0,
        creation: 26_000,
        body: testCase.nextBody,
        ...(testCase.nextContext === undefined ? {} : { ctx: testCase.nextContext }),
      });
      expect(explained.classification).toBe("explained_break");
      expect(explained.reasonCodes).toContain(testCase.reason);
    }
  });

  for (const [ttl, ttlMs] of [
    ["5m", 5 * 60 * 1_000],
    ["1h", 60 * 60 * 1_000],
  ] as const) {
    it(`expires Anthropic cache exactly ${ttl} after the write starts`, () => {
      const body = requestBody({ ttl });
      complete({ body, nowMs: 0, read: 0, creation: 26_000 });
      const expired = complete({ body, nowMs: ttlMs, read: 0 });

      expect(expired.comparison.cacheTtlMs).toBe(ttlMs);
      expect(expired.classification).toBe("explained_break");
      expect(expired.reasonCodes).toEqual(["cache_ttl_expired"]);
    });

    it(`counts the previous long Anthropic response toward the ${ttl} TTL`, () => {
      const body = requestBody({ ttl });
      complete({ body, nowMs: 0, durationMs: 120_000, read: 26_000 });
      const expired = complete({ body, nowMs: ttlMs + 1, read: 0 });

      expect(expired.comparison.gapMs).toBe(ttlMs + 1);
      expect(expired.classification).toBe("explained_break");
      expect(expired.reasonCodes).toEqual(["cache_ttl_expired"]);
    });

    it(`ignores the current long Anthropic response when checking the ${ttl} TTL`, () => {
      const body = requestBody({ ttl });
      complete({ body, nowMs: 0, read: 0, creation: 26_000 });
      const suspect = complete({ body, nowMs: ttlMs - 1, durationMs: 120_000, read: 0 });

      expect(suspect.comparison.gapMs).toBe(ttlMs - 1);
      expect(suspect.classification).toBe("suspected_break");
      expect(suspect.reasonCodes).toEqual(["stable_prefix_cache_drop"]);
    });
  }

  for (const secondStartMs of [10_000, 0]) {
    it(`ignores a late Anthropic write that started ${secondStartMs} ms before the baseline`, () => {
      const first = beginPromptCacheAttempt({
        ctx: context(),
        body: requestBody(),
        attempt: 1,
        resumed: false,
        nowMs: 0,
      });
      const second = complete({
        nowMs: secondStartMs,
        durationMs: 20_000 - secondStartMs,
        read: 0,
        creation: 26_000,
      });
      recordPromptCacheEvent(first, {
        kind: "usage",
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 52_000,
      });
      recordPromptCacheEvent(first, { kind: "message_stop", stop_reason: "stop" });
      finishPromptCacheAttempt(first, "completed", 330_000);
      const late = records.at(-1);
      const third = complete({ nowMs: 340_000, read: 26_000 });

      expect(late?.classification).toBe("excluded");
      expect(late?.reasonCodes).toEqual(["out_of_order_attempt"]);
      expect(late?.comparison.previousSequence).toBeUndefined();
      expect(late?.comparison.gapMs).toBeUndefined();
      expect(third.comparison.previousSequence).toBe(second.sequence);
      expect(third.comparison.expectedCacheReadTokens).toBe(26_000);
      expect(third.comparison.gapMs).toBe(340_000 - secondStartMs);
      expect(third.classification).toBe("healthy");
    });
  }

  it("excludes an Anthropic start timestamp that moved backwards", () => {
    const baseline = establishAnthropicBaseline(1_000);
    const older = complete({ nowMs: 999, read: 0, creation: 52_000 });
    const next = complete({ nowMs: 2_000, read: 26_000 });

    expect(older.classification).toBe("excluded");
    expect(older.reasonCodes).toEqual(["out_of_order_attempt"]);
    expect(next.comparison.previousSequence).toBe(baseline.sequence);
  });

  it("keeps the finish-to-finish gap and strict TTL boundary for Codex", () => {
    const ctx = context({ provider: "codex" });
    const body = { input: ["fixture"] };
    const ttlMs = 5 * 60 * 1_000;
    complete({ ctx, body, nowMs: 0, durationMs: 120_000, read: 26_000 });
    const suspect = complete({ ctx, body, nowMs: ttlMs + 60_000, durationMs: 60_000, read: 0 });

    expect(suspect.comparison.gapMs).toBe(ttlMs);
    expect(suspect.classification).toBe("suspected_break");
  });

  it("excludes refusals and resumed attempts without replacing the baseline", () => {
    establishAnthropicBaseline();
    const refusal = complete({
      nowMs: 2_000,
      read: 0,
      creation: 26_000,
      stopReason: "refusal",
    });
    const resumed = complete({
      nowMs: 3_000,
      read: 0,
      creation: 26_000,
      resumed: true,
      attempt: 2,
    });
    const healthy = complete({
      nowMs: 4_000,
      read: 26_000,
      body: requestBody({ messages: ["first-fixture-turn", "reply"] }),
    });

    expect(refusal.classification).toBe("excluded");
    expect(refusal.reasonCodes).toEqual(["refusal"]);
    expect(resumed.classification).toBe("excluded");
    expect(resumed.reasonCodes).toEqual(["resumed_stream"]);
    expect(healthy.classification).toBe("healthy");
    expect(healthy.comparison.previousSequence).toBe(1);
  });

  it("does not replace a healthy baseline when cache metrics are unavailable", () => {
    establishAnthropicBaseline();
    const unavailable = complete({ nowMs: 2_000 });
    const healthy = complete({
      nowMs: 3_000,
      read: 26_000,
      body: requestBody({ messages: ["first-fixture-turn", "reply", "follow-up"] }),
    });

    expect(unavailable.classification).toBe("insufficient_metrics");
    expect(healthy.classification).toBe("healthy");
    expect(healthy.comparison.previousSequence).toBe(1);
  });

  it("uses the previous read as the expected floor for read-only cache metrics", () => {
    const codex = context({ provider: "codex" as ProviderId, model: "fixture-codex" });
    complete({
      ctx: codex,
      nowMs: 1_000,
      read: 24_000,
      body: requestBody({ model: "fixture-codex" }),
    });
    const suspect = complete({
      ctx: codex,
      nowMs: 2_000,
      read: 0,
      body: requestBody({
        model: "fixture-codex",
        messages: ["first-fixture-turn", "reply", "follow-up"],
      }),
    });

    expect(suspect.classification).toBe("suspected_break");
    expect(suspect.comparison.expectedCacheReadTokens).toBe(24_000);
  });

  it("keeps agent lineages independent", () => {
    const agentA = context({ agentId: "fixture-agent-a" });
    const agentB = context({ agentId: "fixture-agent-b" });
    complete({ ctx: agentA, nowMs: 1_000, read: 0, creation: 26_000 });
    const otherAgent = complete({ ctx: agentB, nowMs: 2_000, read: 0, creation: 0 });

    expect(otherAgent.classification).toBe("baseline");
  });

  it("logs opaque request evidence without prompt, credential, or path content", () => {
    const privatePrompt = "fixture-private-prompt-value";
    const privateCredential = "fixture-secret-token-value";
    const privatePath = "/workspace/private-owner-path";
    const record = complete({
      ctx: context({ cwd: privatePath }),
      body: requestBody({ messages: [privatePrompt], secret: privateCredential }),
      nowMs: 1_000,
      read: 0,
      creation: 26_000,
    });
    const serialized = JSON.stringify(record);

    expect(serialized).not.toContain(privatePrompt);
    expect(serialized).not.toContain(privateCredential);
    expect(serialized).not.toContain("authorization");
    expect(serialized).not.toContain(privatePath);
    expect(record.response.requestId).toBe("req-1000");
    expect(record.response.messageId).toBe("msg-1000");
    expect(record.request.toolNames).toEqual(["Read", "mcp"]);
    expect(record.reasonCodes).toEqual(["first_comparable_request"]);
  });
});
