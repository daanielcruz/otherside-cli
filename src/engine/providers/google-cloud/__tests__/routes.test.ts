import { describe, expect, test } from "bun:test";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { KEPT_THINKING_HEADROOM_TOKENS } from "@/engine/providers/_shared/thinking-off.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isUsableGoogleCloudCredential } from "@/kernel/storage/credentials.ts";
import { routesFromPublisherModels } from "../catalog.ts";
import { config, sanitizeCloudWireBody, vertexAnthropicBetas } from "../config.ts";
import { CLOUD_PROVIDER, cloudEndpoint, models, setVerifiedGoogleCloudRoutes } from "../routes.ts";
import { translateRequest } from "../translate.ts";

const PROJECT = "sample-project";
const SAMPLE_TOOL = {
  name: "ReadLabel",
  description: "Read a label",
  input_schema: { type: "object", properties: {} },
};

function ctxFor(model: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: CLOUD_PROVIDER,
    model,
    effort: null,
    cwd: ".",
    sessionId: "test-session",
    permissionMode: "default",
    ...overrides,
  };
}

describe("google-cloud routes and translation", () => {
  for (const row of models) {
    test(`${row.id} builds a valid project request with tool declarations`, () => {
      const endpoint = new URL(cloudEndpoint(PROJECT, row.id));
      expect(endpoint.hostname).toBe("aiplatform.googleapis.com");
      expect(endpoint.pathname).toStartWith(`/v1/projects/${PROJECT}/locations/global/`);

      const body = translateRequest(
        ctxFor(row.id),
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        [SAMPLE_TOOL],
      ) as Record<string, unknown>;
      const serialized = JSON.stringify(body);
      expect(serialized).toContain("ReadLabel");
      expect(serialized).toContain("hello");

      if (row.id.startsWith("claude-")) {
        expect(endpoint.pathname).toEndWith(`/${row.id}:streamRawPredict`);
        expect(body.anthropic_version).toBe("vertex-2023-10-16");
        expect(body.max_tokens).toBe(128_000);
        expect(body).not.toHaveProperty("model");
        expect(body).not.toHaveProperty("system");
        expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(body.output_config).toEqual({ effort: row.defaultEffort });
      } else if (row.id === "muse-wonder-1.0") {
        expect(endpoint.pathname).toEndWith("/publishers/meta/v1/responses");
        expect(body.model).toBe("muse-wonder-1.0");
        expect(body.store).toBe(false);
        expect(body.prompt_cache_key).toBe("test-session");
        expect(body.include).toEqual(["reasoning.encrypted_content"]);
        expect(body.reasoning).toEqual({ effort: "medium" });
      } else if (row.id.startsWith("deepseek-")) {
        expect(endpoint.pathname).toEndWith("/endpoints/openapi/chat/completions");
        expect(body.model).toBe(`deepseek-ai/${row.id}`);
        expect(body.reasoning_effort).toBe("medium");
        expect(body.tool_choice).toBe("auto");
      } else {
        expect(endpoint.pathname).toEndWith(`/${row.id}:streamGenerateContent`);
        expect(endpoint.search).toBe("?alt=sse");
        expect(body.generationConfig).toEqual({
          thinkingConfig: {
            includeThoughts: true,
            thinkingLevel: (row.defaultEffort ?? "medium").toUpperCase(),
          },
        });
      }
    });
  }

  test("rejects unregistered model paths before sending", () => {
    expect(() => cloudEndpoint(PROJECT, "../other")).toThrow("Unknown Google Cloud model");
  });

  test("drops non-Anthropic thinking blocks before sending to Vertex Claude", () => {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      {
        role: "assistant",
        producedBy: CLOUD_PROVIDER,
        producedModel: "gemini-4-neon",
        content: [
          { type: "thinking", text: "gemini thought", signature: "gemini-sig" },
          { type: "text", text: "answer" },
        ],
      },
      {
        role: "assistant",
        producedBy: CLOUD_PROVIDER,
        producedModel: "claude-opus-5-5",
        content: [
          { type: "thinking", text: "claude thought", signature: "claude-sig" },
          { type: "text", text: "second" },
        ],
      },
    ];
    const body = translateRequest(ctxFor("claude-opus-5-5"), history, []) as {
      messages: Array<{ content: Array<{ type: string; signature?: string }> }>;
    };
    const thinkingBlocks = body.messages.flatMap((m) =>
      m.content.filter((block) => block.type === "thinking"),
    );
    expect(thinkingBlocks).toHaveLength(1);
    expect(thinkingBlocks[0]?.signature).toBe("claude-sig");
  });

  test("replays encrypted reasoning only from the same Meta model", () => {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      {
        role: "assistant",
        producedBy: CLOUD_PROVIDER,
        producedModel: "gemini-4-neon",
        content: [
          { type: "thinking", text: "", signature: "gemini-sig" },
          { type: "text", text: "from gemini" },
        ],
      },
      {
        role: "assistant",
        producedBy: CLOUD_PROVIDER,
        producedModel: "muse-wonder-1.0",
        content: [
          { type: "thinking", text: "", signature: "meta-encrypted-sig" },
          { type: "text", text: "from meta" },
        ],
      },
    ];
    const body = translateRequest(ctxFor("muse-wonder-1.0"), history, []) as {
      input: Array<{ type: string; encrypted_content?: string }>;
    };
    const reasoning = body.input.filter((item) => item.type === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]?.encrypted_content).toBe("meta-encrypted-sig");
  });

  test("marks system, tools, and trailing message with ephemeral cache_control and beta headers for Vertex Claude", () => {
    const body = translateRequest(
      ctxFor("claude-opus-5-5"),
      [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      [
        { name: "ToolSearch", description: "search", input_schema: { type: "object" } },
        { ...SAMPLE_TOOL, defer_loading: true },
      ],
    ) as {
      system?: Array<{ cache_control?: unknown }>;
      tools?: Array<{ cache_control?: unknown }>;
      messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
    };
    expect(body.system?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages.at(-1)?.content.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(vertexAnthropicBetas("claude-opus-5-5", body)).toEqual([
      "interleaved-thinking-2025-05-14",
      "tool-search-tool-2025-10-19",
    ]);
    expect(vertexAnthropicBetas("muse-wonder-1.0", body)).toEqual([]);
  });

  test("validates stored Google Cloud credentials", () => {
    expect(isUsableGoogleCloudCredential({ project: "sample-project", account: "u@e.com" })).toBe(
      true,
    );
    expect(isUsableGoogleCloudCredential({ project: "sample-project", account: "" })).toBe(false);
    expect(isUsableGoogleCloudCredential({ project: "", account: "u@e.com" })).toBe(false);
    expect(isUsableGoogleCloudCredential(null)).toBe(false);
  });

  test("discovers serverless Model Garden chat models, filters non-chat entries, and supports partner MaaS", () => {
    const discovered = routesFromPublisherModels([
      { publisher: "google", id: "gemini-4-hydrogen" },
      { publisher: "google", id: "gemini-4-argon" },
      { publisher: "google", id: "gemini-2.5-pro-tts" },
      { publisher: "google", id: "gemini-embedding-2" },
      { publisher: "meta", id: "muse-spark-1.3" },
      { publisher: "meta", id: "faster-r-cnn" },
      { publisher: "zai-org", id: "glm-5.2-maas" },
      { publisher: "zai-org", id: "glm-ocr" },
      { publisher: "openai", id: "gpt-oss-120b-maas" },
    ]);
    expect(discovered.map((route) => route.id)).toEqual([
      "gemini-4-argon",
      "gemini-4-hydrogen",
      "muse-spark-1.3",
      "gpt-oss-120b-maas",
      "glm-5.2-maas",
    ]);
    expect(discovered[0]?.efforts).toEqual(["low", "medium", "high"]);
    expect(discovered[1]?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(discovered[2]?.protocol).toBe("meta");
    expect(discovered[3]?.displayName).toBe("OpenAI GPT OSS 120b");
    expect(discovered[4]?.displayName).toBe("Z.AI GLM 5.2");

    setVerifiedGoogleCloudRoutes(discovered);
    try {
      const glmBody = translateRequest(
        ctxFor("glm-5.2-maas"),
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        [SAMPLE_TOOL],
      ) as Record<string, unknown>;
      expect(glmBody.model).toBe("zai-org/glm-5.2-maas");
      expect(glmBody.reasoning_effort).toBe("medium");
      expect(cloudEndpoint(PROJECT, "glm-5.2-maas")).toEndWith(
        "/endpoints/openapi/chat/completions",
      );
    } finally {
      setVerifiedGoogleCloudRoutes(null);
    }
  });

  test("retries transient RESOURCE_EXHAUSTED 429 and stops on project quota exceeded", () => {
    const transient = new ProviderHttpError({
      provider: CLOUD_PROVIDER,
      status: 429,
      body: '[{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}]',
    });
    const decision = config.recoverableError?.(transient, ctxFor("muse-wonder-1.0"), 1);
    expect(decision?.kind).toBe("retry");

    const hardQuota = new ProviderHttpError({
      provider: CLOUD_PROVIDER,
      status: 429,
      body: '[{"error":{"code":429,"message":"Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-opus.","status":"RESOURCE_EXHAUSTED"}}]',
    });
    const hardDecision = config.recoverableError?.(hardQuota, ctxFor("claude-opus-5-5"), 1);
    expect(hardDecision?.kind).toBe("fail");
  });

  test("strips foreign auxiliary fields from Meta Responses and OpenAI MaaS wire bodies", () => {
    const metaWire = sanitizeCloudWireBody("muse-wonder-1.0", {
      model: "muse-wonder-1.0",
      store: false,
      input: [],
      thinking: { type: "disabled" },
      output_config: { format: { type: "json_schema" } },
      tools: [],
      tool_choice: "auto",
      max_tokens: 1000,
      temperature: 1,
    });
    expect(metaWire).toEqual({
      model: "muse-wonder-1.0",
      store: false,
      input: [],
    });

    const openaiWire = sanitizeCloudWireBody("deepseek-v4.1-flash-1017-maas", {
      model: "deepseek-ai/deepseek-v4.1-flash-1017-maas",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      thinking: { type: "disabled" },
      output_config: { format: { type: "json_schema" } },
      tools: [],
      tool_choice: "auto",
      parallel_tool_calls: true,
      max_tokens: 256,
    });
    expect(openaiWire).toEqual({
      model: "deepseek-ai/deepseek-v4.1-flash-1017-maas",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      max_tokens: 256 + KEPT_THINKING_HEADROOM_TOKENS,
    });
  });
});
