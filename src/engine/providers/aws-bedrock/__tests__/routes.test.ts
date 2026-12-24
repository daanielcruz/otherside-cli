import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureRuntimeModel,
  findModel,
  modelsForProvider,
  offeredModelId,
  resetRuntimeModelsForTests,
} from "@/engine/model/catalog.ts";
import { KEPT_THINKING_HEADROOM_TOKENS } from "@/engine/providers/_shared/thinking-off.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { routesFromInferenceProfiles } from "../catalog.ts";
import {
  clearDeniedBedrockModels,
  config,
  recordDeniedBedrockModel,
  sanitizeBedrockChatBody,
} from "../config.ts";
import {
  alternateBedrockProfileId,
  BEDROCK_PROVIDER,
  bedrockProfileId,
  models,
  routeFor,
  setVerifiedRoutes,
} from "../routes.ts";
import { translateRequest } from "../translate.ts";

const SAMPLE_TOOL = {
  name: "ReadLabel",
  description: "Read a label",
  input_schema: { type: "object", properties: {} },
};

function ctxFor(model: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: BEDROCK_PROVIDER,
    model,
    effort: null,
    cwd: ".",
    sessionId: "bedrock-test",
    permissionMode: "default",
    ...overrides,
  };
}

describe("aws-bedrock routes and translation", () => {
  for (const row of models) {
    test(`${row.id} resolves cross-region inference profile and translates tool declarations`, () => {
      const usProfile = bedrockProfileId(row.id, "us-east-1");
      const euProfile = bedrockProfileId(row.id, "eu-west-1");
      const body = translateRequest(
        ctxFor(row.id),
        [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        [SAMPLE_TOOL],
      ) as Record<string, unknown>;
      const serialized = JSON.stringify(body);
      expect(serialized).toContain("ReadLabel");
      expect(serialized).toContain("hello");

      if (row.id.startsWith("claude-")) {
        const suffix = row.id === "claude-opus-4-6" ? "claude-opus-4-6-v1" : row.id;
        expect(usProfile).toBe(`us.anthropic.${suffix}`);
        expect(euProfile).toBe(`eu.anthropic.${suffix}`);
        expect(body.anthropic_version).toBe("bedrock-2023-05-31");
        expect(body).not.toHaveProperty("model");
        expect(body).not.toHaveProperty("stream");
        expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
        expect(body.output_config).toEqual({ effort: row.defaultEffort });
      } else {
        expect(usProfile).toBe("us.zai.glm-5.4");
        expect(euProfile).toBe("global.zai.glm-5.4");
        expect(body.model).toBe("zai.glm-5.4");
        expect(body.stream).toBe(true);
        expect(body.reasoning_effort).toBe("highest");
        expect(body.tool_choice).toBe("auto");
      }
    });
  }

  test("maps GLM 5.4 effort levels to low, high, and highest", () => {
    const low = translateRequest(
      ctxFor("zai.glm-5.4", { effort: "low" }),
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      [],
    ) as Record<string, unknown>;
    const high = translateRequest(
      ctxFor("zai.glm-5.4", { effort: "high" }),
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      [],
    ) as Record<string, unknown>;
    const max = translateRequest(
      ctxFor("zai.glm-5.4", { effort: "max" }),
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      [],
    ) as Record<string, unknown>;
    expect(low.reasoning_effort).toBe("low");
    expect(high.reasoning_effort).toBe("high");
    expect(max.reasoning_effort).toBe("highest");
  });

  test("drops GLM thinking blocks when switching to Claude on AWS Bedrock", () => {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      {
        role: "assistant",
        producedBy: BEDROCK_PROVIDER,
        producedModel: "zai.glm-5.4",
        content: [
          { type: "thinking", text: "glm thought", signature: "glm-sig" },
          { type: "text", text: "answer" },
        ],
      },
      {
        role: "assistant",
        producedBy: BEDROCK_PROVIDER,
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

  test("rejects unknown models", () => {
    expect(() => bedrockProfileId("unknown-model", "us-east-1")).toThrow(
      "Unknown AWS Bedrock model",
    );
  });

  test("discovers chat inference profiles, skips non-chat models, and prefers global over regional prefix", () => {
    const discovered = routesFromInferenceProfiles(
      [
        { inferenceProfileId: "global.zai.glm-5.3", inferenceProfileName: "GLOBAL GLM 5.3" },
        { inferenceProfileId: "us.zai.glm-5.3", inferenceProfileName: "US GLM 5.3" },
        {
          inferenceProfileId: "us.anthropic.claude-opus-4-6-v1",
          inferenceProfileName: "US Opus 4.6",
        },
        {
          inferenceProfileId: "global.anthropic.claude-opus-4-6-v1",
          inferenceProfileName: "Global Opus 4.6",
        },
        {
          inferenceProfileId: "us.moonshotai.kimi-k3.1",
          inferenceProfileName: "US Kimi K3.1",
        },
        {
          inferenceProfileId: "us.cohere.embed-v4:0",
          inferenceProfileName: "US Cohere Embed v4",
        },
        {
          inferenceProfileId: "us.stability.stable-fast-upscale-v1:0",
          inferenceProfileName: "US Upscale",
        },
      ],
      "us-east-1",
    );
    expect(discovered.map((route) => route.id)).toEqual([
      "global.anthropic.claude-opus-4-6-v1",
      "us.moonshotai.kimi-k3.1",
      "global.zai.glm-5.3",
    ]);
    expect(discovered[0]?.displayName).toBe("Anthropic Opus 4.6");
    expect(discovered[1]?.family).toBe("openai");
    expect(discovered[1]?.efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(discovered[2]?.displayName).toBe("Z.AI GLM 5.3");
    expect(discovered[2]?.family).toBe("zai");
    expect(bedrockProfileId("global.zai.glm-5.3", "us-east-1")).toBe("global.zai.glm-5.3");
  });

  test("resolves 1M context, effort levels, and anthropic_beta for global Opus 4.6 even outside cache", () => {
    const route = routeFor("global.anthropic.claude-opus-4-6-v1");
    expect(route.contextWindow).toBe(1_000_000);
    expect(route.autoCompactTokenLimit).toBe(967_000);
    expect(route.efforts).toEqual(["low", "medium", "high", "max"]);
    expect(route.defaultEffort).toBe("high");
    expect(bedrockProfileId("global.anthropic.claude-opus-4-6-v1[1m]", "us-east-1")).toBe(
      "global.anthropic.claude-opus-4-6-v1",
    );

    const opusBody = translateRequest(
      ctxFor("global.anthropic.claude-opus-4-6-v1"),
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      [
        { name: "ToolSearch", description: "search", input_schema: { type: "object" } },
        { ...SAMPLE_TOOL, defer_loading: true },
      ],
    ) as Record<string, unknown>;
    expect(opusBody.max_tokens).toBe(64_000);
    expect(opusBody.anthropic_beta).toEqual([
      "context-1m-2025-08-07",
      "interleaved-thinking-2025-05-14",
      "tool-search-tool-2025-10-19",
    ]);

    const haikuBody = translateRequest(
      ctxFor("global.anthropic.claude-haiku-4-5-20251001-v1:0"),
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      [SAMPLE_TOOL],
    ) as Record<string, unknown>;
    expect(haikuBody.anthropic_beta).toBeUndefined();
  });

  test("strips unsupported regex look-around patterns from OpenAI-compat tool schemas", () => {
    const body = translateRequest(
      ctxFor("us.moonshotai.kimi-k3.1"),
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      [
        {
          name: "CheckPath",
          input_schema: {
            type: "object",
            properties: {
              safe: { type: "string", pattern: "^[a-z]+$" },
              lookahead: { type: "string", pattern: "^(?!\\.\\.)[a-z/]+$" },
            },
          },
        },
      ],
    ) as {
      tools: Array<{
        function: {
          parameters: {
            properties: { safe: { pattern?: string }; lookahead: { pattern?: string } };
          };
        };
      }>;
    };
    const props = body.tools[0]?.function.parameters.properties;
    expect(props?.safe.pattern).toBe("^[a-z]+$");
    expect(props?.lookahead.pattern).toBeUndefined();
  });

  test("hides a model from modelAvailable after AWS denies it for the active credential", () => {
    clearDeniedBedrockModels();
    expect(config.modelAvailable?.("claude-opus-5-5", null)).toBe(true);
    recordDeniedBedrockModel("claude-opus-5-5");
    expect(config.modelAvailable?.("claude-opus-5-5", null)).toBe(false);
    expect(config.modelAvailable?.("claude-opus-4-6", null)).toBe(true);
    clearDeniedBedrockModels();
  });

  test("marks system, tools, and trailing message with ephemeral cache_control for Claude", () => {
    const body = translateRequest(
      ctxFor("claude-opus-4-6"),
      [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      [SAMPLE_TOOL],
    ) as {
      system?: Array<{ cache_control?: unknown }>;
      tools?: Array<{ cache_control?: unknown }>;
      messages: Array<{ content: Array<{ cache_control?: unknown }> }>;
    };
    expect(body.system?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools?.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages.at(-1)?.content.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
  });

  afterEach(() => {
    clearDeniedBedrockModels();
    mock.restore();
  });

  test("resolves sibling global and regional inference profiles and sanitizes auxiliary chat bodies", () => {
    expect(alternateBedrockProfileId("global.anthropic.claude-opus-4-6-v1", "us-east-1")).toBe(
      "us.anthropic.claude-opus-4-6-v1",
    );
    expect(alternateBedrockProfileId("us.anthropic.claude-opus-4-6-v1", "us-east-1")).toBe(
      "global.anthropic.claude-opus-4-6-v1",
    );
    expect(alternateBedrockProfileId("global.anthropic.claude-opus-4-6-v1", "eu-west-1")).toBe(
      "eu.anthropic.claude-opus-4-6-v1",
    );

    const sanitized = sanitizeBedrockChatBody(
      {
        model: "ergo",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
        thinking: { type: "disabled" },
        output_config: { format: { type: "json_schema" } },
        tools: [],
        tool_choice: "auto",
        parallel_tool_calls: true,
        max_tokens: 512,
      },
      "global.amazon.ergo-1.0",
    );
    expect(sanitized).toEqual({
      model: "global.amazon.ergo-1.0",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      max_tokens: 512 + KEPT_THINKING_HEADROOM_TOKENS,
    });
  });

  test("an explicit regional profile keeps its id and borrows only the matching model's name", () => {
    const globalId = "global.anthropic.claude-opus-4-6-v1";
    const regional = "us.anthropic.claude-opus-4-6-v1";
    const route = { provider: BEDROCK_PROVIDER, model: regional };
    const displayName = "Anthropic Claude Opus 4.6";
    setVerifiedRoutes([{ ...routeFor(globalId), displayName }]);
    try {
      expect(offeredModelId(route)).toBe(regional);
      expect(findModel(route)).toMatchObject({ id: regional, displayName });
      expect(ensureRuntimeModel(regional, BEDROCK_PROVIDER).displayName).toBe(displayName);
      expect(bedrockProfileId(regional, "us-east-1")).toBe(regional);
      expect(modelsForProvider(BEDROCK_PROVIDER).map((model) => model.id)).toEqual([globalId]);
      expect(findModel({ ...route, model: `${regional}0` })).toBeUndefined();
    } finally {
      setVerifiedRoutes(null);
      resetRuntimeModelsForTests();
    }
  });

  test("runtime limits follow the selected profile without a cached catalog", () => {
    try {
      for (const prefix of ["global", "us"]) {
        const id = `${prefix}.anthropic.claude-opus-4-6-v1`;
        expect(ensureRuntimeModel(id, BEDROCK_PROVIDER)).toMatchObject({
          id,
          contextWindow: 1_000_000,
          autoCompactTokenLimit: 967_000,
          efforts: ["low", "medium", "high", "max"],
          defaultEffort: "high",
        });
      }
    } finally {
      resetRuntimeModelsForTests();
    }
  });

  test("Claude throttling retries stay on the selected profile", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bedrock-throttle-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = tempDir;
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    let message = "Too many tokens per day, please wait before trying again.";
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return Response.json(
        { message },
        {
          status: 429,
          headers: { "x-amzn-errortype": "ThrottlingException" },
        },
      );
    }) as typeof fetch;
    try {
      await saveFor("aws-bedrock", { apiKey: "bedrock-test-key", region: "us-east-1" });
      for (const profile of ["global", "us"]) {
        const ctx = ctxFor(`${profile}.anthropic.claude-opus-4-6-v1`);
        for (message of [
          "Too many tokens per day, please wait before trying again.",
          "Too many requests.",
        ]) {
          urls.length = 0;
          const stream = config.stream!(ctx, {}, new AbortController().signal);
          const error = await stream[Symbol.asyncIterator]()
            .next()
            .catch((cause: unknown) => cause);
          expect(error).toMatchObject({ status: 429 });
          expect(urls).toHaveLength(1);
          expect(urls[0]).toContain(`/model/${ctx.model}/`);
          expect(config.recoverableError!(error, ctx).kind).toBe("retry");
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(tempDir);
    }
  });

  test("chat completions retain the regional profile after a daily cap", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "bedrock-failover-"));
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = tempDir;
    const originalFetch = globalThis.fetch;

    const profiles: string[] = [];
    globalThis.fetch = (async (_input: unknown, init: RequestInit) => {
      const { model } = JSON.parse(String(init.body));
      profiles.push(model);
      if (model === "global.amazon.ergo-1.0") {
        return new Response(
          '{"message":"Too many tokens per day, please wait before trying again."}',
          {
            status: 429,
            headers: { "x-amzn-errortype": "ThrottlingException" },
          },
        );
      }
      return new Response("ok-regional", { status: 200 });
    }) as unknown as typeof fetch;

    try {
      await saveFor("aws-bedrock", { apiKey: "bedrock-test-key", region: "us-east-1" });
      const ctx = ctxFor("global.amazon.ergo-1.0");
      for (let turn = 0; turn < 2; turn++) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of config.stream!(
          ctx,
          { messages: [] },
          new AbortController().signal,
        )) {
          chunks.push(chunk);
        }
        expect(Buffer.concat(chunks).toString("utf8")).toBe("ok-regional");
      }
      expect(profiles).toEqual([ctx.model, "us.amazon.ergo-1.0", "us.amazon.ergo-1.0"]);
    } finally {
      globalThis.fetch = originalFetch;
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(tempDir);
      clearDeniedBedrockModels();
    }
  });
});
