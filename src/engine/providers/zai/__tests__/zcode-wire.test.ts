import { describe, expect, it } from "bun:test";
import { release as osRelease } from "node:os";
import { NON_VISION_IMAGE_PLACEHOLDER } from "@/engine/model/facts/capabilities.ts";
import { buildZaiWebSearchBody } from "@/engine/tools/zai.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { config, MODELS } from "../config.ts";
import {
  API_MESSAGES_URL,
  authHeader,
  fingerprint,
  ZCODE_BETA_WEB_SEARCH,
} from "../fingerprint.ts";
import { translateRequestZai } from "../translate.ts";

const ctx: RequestContext = {
  provider: "zai",
  model: "glm-5.2",
  effort: "high",
  permissionMode: "default",
  sessionId: "sess-glm-wire",
  cwd: "/tmp/glm-wire",
  agentic: true,
};

function redactVolatile(headers: Record<string, string>): Record<string, string> {
  const out = { ...headers };
  for (const key of ["x-query-id", "x-request-id", "x-zcode-trace-id"]) out[key] = `<${key}>`;
  return out;
}

describe("zai ZCode wire bodies", () => {
  it("uses the API-key Anthropic Messages endpoint", () => {
    expect(API_MESSAGES_URL).toBe("https://api.z.ai/api/anthropic/v1/messages");
  });

  it("builds ZCode auth and request headers", () => {
    const fp = fingerprint(ctx);
    expect(
      redactVolatile({ "user-agent": fp.userAgent, ...fp.extraHeaders, ...authHeader("jwt") }),
    ).toEqual({
      "user-agent": "ZCode/4.2.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24",
      "anthropic-beta": "mid-conversation-system-2026-04-07",
      "anthropic-version": "2023-06-01",
      "http-referer": "https://zcode.z.ai",
      "x-os-category":
        process.platform === "darwin"
          ? "macos"
          : process.platform === "win32"
            ? "windows"
            : process.platform,
      "x-os-version": osRelease(),
      "x-platform": `${process.platform}-${process.arch}`,
      "x-request-id": "<x-request-id>",
      "x-session-id": "sess-glm-wire",
      "x-title": "Z Code@cli",
      "x-client-language": Intl.DateTimeFormat().resolvedOptions().locale,
      "x-client-timezone": Intl.DateTimeFormat().resolvedOptions().timeZone,
      "x-release-channel": "production",
      "x-zcode-query-source": "main_turn",
      "x-zcode-session-type": "main",
      "x-zcode-agent": "glm",
      "x-zcode-app-version": "4.2.0",
      "x-zcode-trace-id": "<x-zcode-trace-id>",
      Connection: "close",
      "x-query-id": "<x-query-id>",
      authorization: "Bearer jwt",
      "x-api-key": "jwt",
    });

    const webFp = fingerprint(ctx, ZCODE_BETA_WEB_SEARCH);
    expect(webFp.extraHeaders["anthropic-beta"]).toBe("code-execution-web-tools-2026-02-09");
    expect(webFp.extraHeaders["x-query-id"]).toBeUndefined();
  });

  it("keeps x-query-id stable across subrequests within one turn, fresh on a new turn", () => {
    const turnA1 = fingerprint({ ...ctx, turnId: "turn-a" });
    const turnA2 = fingerprint({ ...ctx, turnId: "turn-a" });
    const turnB1 = fingerprint({ ...ctx, turnId: "turn-b" });

    expect(turnA2.extraHeaders["x-query-id"]).toBe(turnA1.extraHeaders["x-query-id"]);
    expect(turnB1.extraHeaders["x-query-id"]).not.toBe(turnA1.extraHeaders["x-query-id"]);
  });

  it("passes cache_control through verbatim — placement is composeZaiMessages' job, not translate's", () => {
    const messages: Message[] = [
      {
        role: "system",
        content: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }],
      },
    ];

    expect(translateRequestZai(ctx, messages, [])).toMatchObject({
      system: [{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }],
        },
      ],
    });
  });

  it("replays PDF tool results as an unavailable-content placeholder", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "pdf", name: "Read", input: { file_path: "/tmp/a.pdf" } },
        ],
      },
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
                filename: "a.pdf",
                pageCount: 1,
                bytes: 3,
              },
            ],
          },
        ],
      },
    ];
    const body = translateRequestZai(ctx, messages, []) as { messages: unknown };

    expect(body.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "pdf", name: "Read", input: { file_path: "/tmp/a.pdf" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "pdf",
            content: [
              {
                type: "text",
                text: "[PDF content is unavailable on this provider. Re-read the file to provide page images.]",
              },
            ],
          },
        ],
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("cGRm");
  });

  it("exposes the ZCode GLM model roster", () => {
    expect(MODELS.map((model) => model.id)).toEqual([
      "glm-5.4",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.2",
      "glm-5-turbo",
    ]);
    expect(Object.fromEntries(MODELS.map((model) => [model.id, model.contextWindow]))).toEqual({
      "glm-5.4": 1_000_000,
      "glm-5.3": 1_000_000,
      "glm-5.3-flash": 1_000_000,
      "glm-5.2": 1_000_000,
      "glm-5-turbo": 200_000,
    });
    expect(Object.fromEntries(MODELS.map((model) => [model.id, model.defaultEffort]))).toEqual({
      "glm-5.4": "max",
      "glm-5.3": "max",
      "glm-5.3-flash": "max",
      "glm-5.2": "max",
      "glm-5-turbo": null,
    });
    expect(Object.fromEntries(MODELS.map((model) => [model.id, model.efforts]))).toEqual({
      "glm-5.4": ["low", "high", "max"],
      "glm-5.3": ["low", "high", "max"],
      "glm-5.3-flash": ["low", "high", "max"],
      "glm-5.2": ["high", "max"],
      "glm-5-turbo": [],
    });
  });

  it("keeps GLM-5.4 thinking enabled without a fixed budget", () => {
    const body = translateRequestZai(
      { ...ctx, model: "glm-5.4", disableThinking: true, effort: "max" },
      [],
      [],
    );
    expect(body).toMatchObject({
      model: "GLM-5.4",
      max_tokens: 128_000,
      output_config: { effort: "max" },
    });
    expect(body).toHaveProperty("thinking", { type: "enabled" });
  });

  it("uses GLM-5.3 as the provider default", () => {
    expect(config.defaultModelId).toBe("glm-5.3");
  });

  it.each([
    "glm-5.3",
    "glm-5.3-flash",
  ])("keeps reasoning enabled on %s and sends low effort", (model) => {
    expect(
      translateRequestZai({ ...ctx, model, disableThinking: true, effort: "low" }, [], []),
    ).toMatchObject({
      thinking: { type: "enabled", budget_tokens: 32_000 },
      output_config: { effort: "low" },
    });
  });

  it.each([
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.3[1m]",
    "glm-5.3-flash[1m]",
  ])("allows 128K output tokens on %s", (model) => {
    expect(translateRequestZai({ ...ctx, model }, [], [])).toMatchObject({
      max_tokens: 128_000,
      thinking: { type: "enabled", budget_tokens: 32_000 },
      output_config: { effort: "high" },
    });
  });

  it.each(["glm-5.2", "glm-5-turbo"])("keeps the output limit on %s", (model) => {
    expect(translateRequestZai({ ...ctx, model }, [], [])).toHaveProperty("max_tokens", 64_000);
  });

  it("keeps image blocks on GLM-5.2 for the server-side image tool", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } },
        ],
      },
    ];

    expect(translateRequestZai(ctx, messages, [])).toMatchObject({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } },
          ],
        },
      ],
    });
  });

  it("keeps native vision on GLM-5.3-Flash but not the text-only flagship", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "fixture-image" },
          },
        ],
      },
    ];
    const textBody = JSON.stringify(
      translateRequestZai({ ...ctx, model: "glm-5.3" }, messages, []),
    );
    expect(textBody).not.toContain("fixture-image");
    expect(textBody).toContain(NON_VISION_IMAGE_PLACEHOLDER);
    expect(
      JSON.stringify(translateRequestZai({ ...ctx, model: "glm-5.3-flash" }, messages, [])),
    ).toContain("fixture-image");
  });

  it("strips image blocks on GLM-5-Turbo", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1n" } },
        ],
      },
    ];

    const body = translateRequestZai({ ...ctx, model: "glm-5-turbo" }, messages, []);

    expect(body).toMatchObject({
      model: "GLM-5-Turbo",
      thinking: { type: "enabled", budget_tokens: 1024 },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe" },
            { type: "text", text: NON_VISION_IMAGE_PLACEHOLDER },
          ],
        },
      ],
    });
    expect(body).not.toHaveProperty("output_config");
  });

  it.each(["glm-5.4", "glm-5.4[1m]"])("keeps %s search on its session at low effort", (model) => {
    const route = { ...ctx, model };
    const chat = translateRequestZai(route, [], []) as { metadata: unknown };
    const search = buildZaiWebSearchBody("moon landing", route);
    expect(search).toMatchObject({
      model: "GLM-5.4",
      metadata: chat.metadata,
      max_tokens: 4096,
      output_config: { effort: "low" },
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 8 }],
    });
    expect(search.thinking).toEqual({ type: "enabled" });
    const headers = fingerprint(route, ZCODE_BETA_WEB_SEARCH).extraHeaders;
    expect(headers["x-zcode-query-source"]).toBe("web_search_tool");
    expect(headers["x-zcode-session-type"]).toBe("main");
    expect(headers["x-query-id"]).toBeUndefined();
  });

  it("builds the same-endpoint web_search_20260209 request body", () => {
    expect(buildZaiWebSearchBody("claude mythos", ctx)).toEqual({
      model: "GLM-5.2",
      max_tokens: 4096,
      system: [
        {
          type: "text",
          text: "You are an assistant for performing a web search tool use.",
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Perform a web search for the query: claude mythos",
            },
          ],
        },
      ],
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 8 }],
      tool_choice: { type: "auto" },
      stream: true,
    });
  });
});
