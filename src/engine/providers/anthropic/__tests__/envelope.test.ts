import { describe, expect, it } from "bun:test";
import { knowledgeCutoffFor } from "@/engine/model/facts/knowledge-cutoff.ts";
import {
  fingerprint,
  REDACT_THINKING_BETA,
} from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import {
  anthropicEnvelopeDefaults,
  applyAnthropicThinkingDisplay,
  maxOutputTokensForModel,
} from "@/engine/providers/anthropic/envelope.ts";
import {
  subagentBillingHeader,
  systemBillingHeader,
} from "@/engine/providers/anthropic/preamble.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { translateRequestAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();

const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5",
    effort: null,
    permissionMode: "default",
    sessionId: "thinking-summary-test",
    cwd: "/tmp",
    agentic: true,
    ...overrides,
  };
}

describe("Anthropic model envelope", () => {
  it("uses the 64K default output limit for Opus 5", () => {
    expect(maxOutputTokensForModel("claude-opus-5")).toBe(64_000);
    expect(maxOutputTokensForModel("claude-opus-5[1m]")).toBe(64_000);
  });

  it.each([
    "low",
    "medium",
    "high",
    "max",
  ] as const)("sends Opus 4.6 with adaptive thinking and %s effort", (effort) => {
    const body = translateRequestAnthropic(
      context({ model: "claude-opus-4-6", effort }),
      messages,
      [],
    ) as Record<string, unknown>;
    expect(body.model).toBe("claude-opus-4-6");
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort });
  });

  it.each([
    "claude-opus-4-8",
    "claude-opus-4-7",
  ])("sends %s with adaptive thinking, xhigh effort, and 64K output", (model) => {
    const body = translateRequestAnthropic(
      context({ model, effort: "xhigh" }),
      messages,
      [],
    ) as Record<string, unknown>;
    expect(body.model).toBe(model);
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "xhigh" });
    expect(maxOutputTokensForModel(model)).toBe(64_000);
  });

  it("defaults adaptive thinking to the visible summarized envelope", () => {
    expect(anthropicEnvelopeDefaults().thinking).toEqual({
      type: "adaptive",
      display: "summarized",
    });
  });

  it("can omit the display field without changing the adaptive envelope", () => {
    const body = anthropicEnvelopeDefaults();
    applyAnthropicThinkingDisplay(body, "omitted");
    expect(body.thinking).toEqual({ type: "adaptive" });
  });
});

describe("Anthropic thinking-summary gate", () => {
  it("sends summarized thinking and omits the redact beta by default", () => {
    const ctx = context();
    const body = translateRequestAnthropic(ctx, messages, []) as Record<string, unknown>;
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(fingerprint(ctx, body).betaHeaders).not.toContain(REDACT_THINKING_BETA);
  });

  it("sends bare adaptive thinking and the redact beta when summaries are hidden", () => {
    const ctx = context({ showThinkingSummaries: false });
    const body = translateRequestAnthropic(ctx, messages, []) as Record<string, unknown>;
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(fingerprint(ctx, body).betaHeaders).toContain(REDACT_THINKING_BETA);
  });
});

describe("Anthropic request class and thinking binding", () => {
  function classOf(overrides: Partial<RequestContext>): string | undefined {
    return fingerprint(context(overrides)).extraHeaders?.["x-claude-code-request-class"];
  }

  it("names each kind of request by what it is doing", () => {
    expect(classOf({})).toBe("main");
    expect(classOf({ agentOwnerId: "agent-1" })).toBe("subagent");
    expect(classOf({ isForkChild: true })).toBe("subagent");
    expect(classOf({ isCompaction: true })).toBe("compaction");
    expect(classOf({ agentic: false })).toBe("auxiliary");
    expect(classOf({ cacheRole: "side-question" })).toBe("auxiliary");
  });

  it("tells the service how to serve each kind of request", () => {
    const servedAs = (overrides: Partial<RequestContext>) =>
      fingerprint(context(overrides)).extraHeaders?.["x-claude-1p-request-class"];
    expect(servedAs({})).toBe("main");
    expect(servedAs({ isCompaction: true })).toBe("main");
    expect(servedAs({ agentic: false, requestRole: "memory_recall" })).toBe("main");
    expect(servedAs({ agentOwnerId: "agent-1" })).toBe("blocking-subagent");
    expect(servedAs({ agentOwnerId: "agent-1", workflowAgent: true })).toBe("background-task");
    expect(servedAs({ agentic: false, cacheRole: "title" })).toBe("summary-extraction");
    expect(servedAs({ cacheRole: "side-question" })).toBe("summary-extraction");
  });

  it("names an agent's type, built-in by id and any other as custom", () => {
    const agentTypeOf = (overrides: Partial<RequestContext>) =>
      fingerprint(context({ agentOwnerId: "agent-1", ...overrides })).extraHeaders?.[
        "x-claude-code-agent-type"
      ];
    expect(agentTypeOf({ agentType: "general-purpose", agentTypeIsBuiltin: true })).toBe(
      "general-purpose",
    );
    expect(agentTypeOf({ agentType: "explore", agentTypeIsBuiltin: true })).toBe("explore");
    expect(agentTypeOf({ agentType: "my-reviewer", agentTypeIsBuiltin: false })).toBe("custom");
    expect(agentTypeOf({})).toBeUndefined();
    expect(
      fingerprint(context({ agentType: "general-purpose", agentTypeIsBuiltin: true }))
        .extraHeaders?.["x-claude-code-agent-type"],
    ).toBeUndefined();
  });

  it("names the turn's prompt on main and agent requests, never on the client's own work", () => {
    const promptPosition = {
      promptId: "3da731d5-0559-4158-93a7-6bfb8a4d801f",
      origin: "human" as const,
      promptIndex: 1,
      turnIndex: 1,
    };
    const promptIdOf = (overrides: Partial<RequestContext>) =>
      fingerprint(context({ promptPosition, ...overrides })).extraHeaders?.[
        "x-claude-code-prompt-id"
      ];
    expect(promptIdOf({})).toBe(promptPosition.promptId);
    expect(promptIdOf({ agentOwnerId: "agent-1" })).toBe(promptPosition.promptId);
    expect(promptIdOf({ agentic: false })).toBeUndefined();
    expect(promptIdOf({ cacheRole: "side-question" })).toBeUndefined();
    expect(promptIdOf({ isCompaction: true })).toBeUndefined();
    expect(fingerprint(context()).extraHeaders?.["x-claude-code-prompt-id"]).toBeUndefined();
  });

  it("opts into thinking binding only when the request reasons", () => {
    const binding = "thinking-binding-controls-2026-08-01";
    const betas = (body: unknown, overrides: Partial<RequestContext> = {}) =>
      fingerprint(context(overrides), body).betaHeaders;
    expect(betas({ thinking: { type: "adaptive" } })).toContain(binding);
    expect(betas({ thinking: { type: "enabled", budget_tokens: 1024 } })).toContain(binding);
    expect(betas({ thinking: { type: "disabled" } })).not.toContain(binding);
    expect(betas({})).not.toContain(binding);
    expect(betas({ thinking: { type: "adaptive" } }, { disableThinking: true })).not.toContain(
      binding,
    );
  });
});

describe("Anthropic per-model capability betas", () => {
  const perTurn = "per-turn-control-2026-07-01";
  const clearAt = "mid-conversation-system-clear-at-2026-08-21";
  const sideQuery = "claude-code-side-query-2026-09-29";
  const betasOf = (overrides: Partial<RequestContext>, body: unknown = {}) =>
    fingerprint(context(overrides), body).betaHeaders ?? [];

  it("declares only the features its requests use, never clearable system messages or per-turn effort", () => {
    const sonnet = betasOf(
      { model: "claude-sonnet-5-5" },
      {
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        tools: [{ name: "ToolSearch" }, { name: "WebFetch", defer_loading: true }],
      },
    );
    expect(sonnet).toEqual([
      "claude-code-20250219",
      "oauth-2025-04-20",
      "interleaved-thinking-2025-05-14",
      "context-management-2025-06-27",
      "prompt-caching-scope-2026-01-05",
      "thinking-token-count-2026-05-13",
      "advanced-tool-use-2025-11-20",
      "effort-2025-11-24",
      "thinking-binding-controls-2026-08-01",
      "extended-cache-ttl-2025-04-11",
    ]);
    for (const model of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-fable-5-2",
      "claude-haiku-5-5",
      "claude-opus-4-8",
      "claude-opus-4-6",
    ]) {
      expect(betasOf({ model })).not.toContain(perTurn);
      expect(betasOf({ model })).not.toContain(clearAt);
    }
  });

  it("marks a side job as a side query, never the conversation's own work", () => {
    const title = betasOf(
      { model: "claude-haiku-5-5", agentic: false, cacheRole: "title" },
      { output_config: { effort: "medium", format: { type: "json_schema" } } },
    );
    expect(title).toEqual([
      "oauth-2025-04-20",
      "interleaved-thinking-2025-05-14",
      "context-management-2025-06-27",
      "prompt-caching-scope-2026-01-05",
      "thinking-token-count-2026-05-13",
      sideQuery,
      "effort-2025-11-24",
      "structured-outputs-2025-12-15",
    ]);
    expect(
      betasOf({ model: "claude-haiku-5-5", agentic: false, requestRole: "memory_recall" }),
    ).not.toContain(sideQuery);
    expect(betasOf({ model: "claude-sonnet-5-5" })).not.toContain(sideQuery);
    expect(betasOf({ model: "claude-sonnet-5-5", agentOwnerId: "agent-1" })).not.toContain(
      sideQuery,
    );
  });
});

describe("Anthropic request effort", () => {
  it("states the effort for the whole request and never on a message", () => {
    const text = (value: string) => ({ type: "text" as const, text: value });
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]) {
      const body = translateRequestAnthropic(
        context({ model, effort: "high" }),
        [
          { role: "user", content: [text("first")] },
          { role: "assistant", content: [text("answer")] },
          { role: "user", content: [text("second")] },
        ],
        [],
      ) as { output_config?: unknown; messages: Array<Record<string, unknown>> };
      expect(body.output_config).toEqual({ effort: "high" });
      expect(body.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
      expect(body.messages.some((message) => "output_config" in message)).toBe(false);
    }
  });
});

describe("Anthropic wire entrypoint", () => {
  it("names the launch surface from the runtime kind", () => {
    const restore = getRuntimeKind();
    try {
      setRuntimeKind("print");
      expect(fingerprint(context()).userAgent).toContain("(external, sdk-cli)");
      expect(systemBillingHeader(STANDARD_SIGN_IN, "fixture")).toContain("cc_entrypoint=sdk-cli;");
      expect(subagentBillingHeader(STANDARD_SIGN_IN, "fixture")).toContain(
        "cc_entrypoint=sdk-cli;",
      );
      setRuntimeKind("interactive");
      expect(fingerprint(context()).userAgent).toContain("(external, cli)");
      expect(systemBillingHeader(STANDARD_SIGN_IN, "fixture")).toContain("cc_entrypoint=cli;");
      setRuntimeKind("piped");
      expect(fingerprint(context()).userAgent).toContain("(external, cli)");
    } finally {
      setRuntimeKind(restore);
    }
  });
});

describe("Anthropic point-release model facts", () => {
  it("gives Opus 5.5 the 128K default output limit, apart from Opus 5", () => {
    expect(maxOutputTokensForModel("claude-opus-5-5")).toBe(128_000);
    expect(maxOutputTokensForModel("claude-opus-5-5[1m]")).toBe(128_000);
    expect(maxOutputTokensForModel("claude-opus-5")).toBe(64_000);
  });

  it("resolves a point release's cutoff before its family's", () => {
    expect(knowledgeCutoffFor("claude-opus-5-5")).toBe("June 2026");
    expect(knowledgeCutoffFor("claude-opus-5")).toBe("May 2026");
    expect(knowledgeCutoffFor("claude-fable-5-2")).toBe("June 2026");
    expect(knowledgeCutoffFor("claude-fable-5")).toBe("January 2026");
  });

  it("gives Fable 5.2 its own cutoff and the 128K default output limit", () => {
    expect(knowledgeCutoffFor("claude-fable-5-2")).toBe("June 2026");
    expect(maxOutputTokensForModel("claude-fable-5-2")).toBe(128_000);
    expect(knowledgeCutoffFor("claude-mythos-5-2")).toBe("June 2026");
    expect(maxOutputTokensForModel("claude-mythos-5-2")).toBe(128_000);
  });
});
