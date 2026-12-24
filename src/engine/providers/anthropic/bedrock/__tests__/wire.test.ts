import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  inferenceProfileId,
  inferenceProfilePrefix,
  invokeStreamPath,
} from "@/engine/providers/anthropic/bedrock/models.ts";
import {
  bedrockBetas,
  bedrockInvocation,
  bedrockFingerprint as fingerprint,
} from "@/engine/providers/anthropic/bedrock/transport.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const HARNESS: ComposedHarness = {
  layers: [],
  combined: "",
  systemBlocks: [
    { text: "\nFIXED-STATIC-A", phase: "static" },
    { text: "FIXED-STATIC-B", phase: "static" },
    { text: "FIXED-DYNAMIC-ENV", phase: "dynamic" },
  ],
  userPrepend: [],
  midSystemBlocks: [{ text: "mid-conversation note", bundleKey: "context" }],
  midSystemPromotion: "unwrapped",
};

const MESSAGES: Message[] = [{ role: "user", content: [{ type: "text", text: "say hi" }] }];

const DEFERRED_TOOLS: unknown[] = [
  { name: "ToolSearch", description: "Search tools.", input_schema: { type: "object" } },
  {
    name: "DeferredToolPlaceholder",
    description: "Deferred.",
    input_schema: { type: "object" },
    defer_loading: true,
  },
  { name: "Write", description: "Write a file.", input_schema: { type: "object" } },
];

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "sess-fixture-00000000-0000-0000-0000-000000000000",
    cwd: "/tmp/fixture",
    agentic: true,
    ...overrides,
  } as RequestContext;
}

function bedrockBody(ctx: RequestContext, tools: unknown[] = []): Record<string, unknown> {
  const composed = config.composeMessages?.(HARNESS, MESSAGES, ctx) ?? [];
  return config.translateRequest?.(ctx, composed, tools) as Record<string, unknown>;
}

function cacheMarkers(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(cacheMarkers);
  if (value === null || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const own = record.cache_control === undefined ? [] : [record.cache_control];
  return [...own, ...Object.values(record).flatMap(cacheMarkers)];
}

const savedSelection = process.env.OTHERSIDE_USE_BEDROCK;

beforeAll(() => {
  registerAllProviders();
  process.env.OTHERSIDE_USE_BEDROCK = "1";
});

afterAll(() => {
  if (savedSelection === undefined) delete process.env.OTHERSIDE_USE_BEDROCK;
  else process.env.OTHERSIDE_USE_BEDROCK = savedSelection;
});

describe("Bedrock model ids", () => {
  it("follows the region with its inference-profile prefix", () => {
    expect(inferenceProfilePrefix("us-east-1")).toBe("us");
    expect(inferenceProfilePrefix("us-gov-west-1")).toBe("us-gov");
    expect(inferenceProfilePrefix("eu-central-1")).toBe("eu");
    expect(inferenceProfilePrefix("ap-northeast-1")).toBe("apac");
    expect(inferenceProfilePrefix("ca-central-1")).toBe("global");
  });

  it("names the one irregular profile and drops the context suffix", () => {
    expect(inferenceProfileId("claude-opus-5-5", "us-west-2")).toBe("us.anthropic.claude-opus-5-5");
    expect(inferenceProfileId("claude-opus-4-6", "eu-west-1")).toBe(
      "eu.anthropic.claude-opus-4-6-v1",
    );
    expect(inferenceProfileId("claude-opus-4-8[1m]", "us-east-1")).toBe(
      "us.anthropic.claude-opus-4-8",
    );
  });

  it("encodes the profile id once in the path", () => {
    expect(invokeStreamPath("us.anthropic.claude-opus-5-5")).toBe(
      "/model/us.anthropic.claude-opus-5-5/invoke-with-response-stream",
    );
    expect(invokeStreamPath("us.anthropic.claude-x-v1:0")).toBe(
      "/model/us.anthropic.claude-x-v1%3A0/invoke-with-response-stream",
    );
  });
});

describe("Bedrock request envelope", () => {
  it("sends the InvokeModel body: no model, no stream, betas then version last", () => {
    const ctx = context();
    const invocation = bedrockInvocation(ctx, bedrockBody(ctx, DEFERRED_TOOLS), "us-east-1");
    expect(invocation.path).toBe("/model/us.anthropic.claude-opus-5-5/invoke-with-response-stream");
    expect(Object.keys(invocation.body)).toEqual([
      "messages",
      "system",
      "tools",
      "metadata",
      "max_tokens",
      "thinking",
      "anthropic_beta",
      "output_config",
      "anthropic_version",
    ]);
    expect(invocation.body.anthropic_version).toBe("bedrock-2023-05-31");
    expect(invocation.body.anthropic_beta).toEqual([
      "interleaved-thinking-2025-05-14",
      "tool-search-tool-2025-10-19",
      "thinking-token-count-2026-05-13",
    ]);
  });

  it("keeps the client betas in the header and the request-feature betas in the body", () => {
    const ctx = context({ model: "claude-opus-4-8[1m]" });
    const body = bedrockBody(ctx);
    const betas = bedrockBetas(ctx, body);
    expect(betas.header).toEqual([
      "claude-code-20250219",
      "thinking-token-count-2026-05-13",
      "effort-2025-11-24",
    ]);
    expect(betas.body).toEqual([
      "interleaved-thinking-2025-05-14",
      "context-1m-2025-08-07",
      "thinking-token-count-2026-05-13",
    ]);
    expect(fingerprint(ctx, body).extraHeaders["anthropic-beta"]).toBe(betas.header.join(","));
  });

  it("asks for structured output in the body when the request carries a format", () => {
    const ctx = context();
    const body = { ...bedrockBody(ctx), output_config: { format: { type: "json_schema" } } };
    expect(bedrockBetas(ctx, body).body).toContain("structured-outputs-2025-12-15");
    expect(bedrockBetas(ctx, body).header).not.toContain("effort-2025-11-24");
  });

  it("names no account, keeps the device, and sends no context management", () => {
    const body = bedrockBody(context());
    expect(body.context_management).toBeUndefined();
    const userId = JSON.parse(String((body.metadata as { user_id: string }).user_id));
    expect(userId.account_uuid).toBe("");
    expect(userId.device_id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("marks every cache breakpoint with the plain five-minute marker", () => {
    const markers = cacheMarkers(bedrockBody(context()));
    expect(markers.length).toBeGreaterThan(0);
    expect(markers.every((marker) => JSON.stringify(marker) === '{"type":"ephemeral"}')).toBe(true);
  });

  it("opens with the billing line, the opener and one harness block", () => {
    setRuntimeKind("interactive");
    const system = bedrockBody(context()).system as Array<Record<string, unknown>>;
    expect(system).toHaveLength(3);
    expect(String(system[0]?.text)).toMatch(
      /^x-anthropic-billing-header: cc_version=[\d.]+\.[0-9a-f]{3}; cc_entrypoint=cli;$/,
    );
    expect(system[0]?.cache_control).toBeUndefined();
    expect(system[1]?.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(system[2]?.text).toBe("\nFIXED-STATIC-A\n\nFIXED-STATIC-B\n\nFIXED-DYNAMIC-ENV");
    setRuntimeKind(null);
  });

  it("names the print surface in the billing line and user agent", () => {
    setRuntimeKind("print");
    const ctx = context();
    const system = bedrockBody(ctx).system as Array<Record<string, unknown>>;
    expect(String(system[0]?.text)).toContain("cc_entrypoint=sdk-cli;");
    expect(fingerprint(ctx).userAgent).toMatch(/\(external, sdk-cli\)$/);
    setRuntimeKind(null);
  });

  it("lifts harness reminders into a system message and declares tools without eager streaming", () => {
    const body = bedrockBody(context(), DEFERRED_TOOLS);
    const roles = (body.messages as Array<{ role: string }>).map((message) => message.role);
    expect(roles).toEqual(["user", "system"]);
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools.every((tool) => !("eager_input_streaming" in tool))).toBe(true);
  });

  it("sends the client headers and no per-request or agent identifiers", () => {
    const headers = fingerprint(context({ agentOwnerId: "agent-fixture" })).extraHeaders;
    expect(Object.keys(headers).map((name) => name.toLowerCase())).toEqual([
      "x-stainless-lang",
      "x-stainless-package-version",
      "x-stainless-runtime",
      "x-stainless-runtime-version",
      "x-stainless-timeout",
      "x-stainless-retry-count",
      "x-stainless-arch",
      "x-stainless-os",
      "x-claude-code-session-id",
      "anthropic-version",
      "anthropic-beta",
      "anthropic-dangerous-direct-browser-access",
      "x-app",
    ]);
  });
});
