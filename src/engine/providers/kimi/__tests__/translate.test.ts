import { beforeAll, describe, expect, test } from "bun:test";
import { registerProviderConfig } from "@/engine/contract/registry.ts";
import { config, MODELS } from "@/engine/providers/kimi/config.ts";

import { translateRequestKimi } from "@/engine/providers/kimi/translate.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

beforeAll(() => registerProviderConfig(config));

const context: RequestContext = {
  provider: "kimi",
  model: "k3",
  effort: "max",
  permissionMode: "default",
  sessionId: "kimi-test-session",
  cwd: "/workspace/fixture",
};

function request(
  overrides: Partial<RequestContext> = {},
  messages: Message[] = [],
  tools: unknown[] = [],
) {
  return translateRequestKimi({ ...context, ...overrides }, messages, tools) as Record<
    string,
    unknown
  >;
}

describe("Kimi request", () => {
  test.each(["low", "high", "max"] as const)("places %s effort in output_config", (effort) => {
    const body = request({ effort });
    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.output_config).toEqual({ effort });
  });

  test("omits effort when thinking is disabled or the model has no effort control", () => {
    expect(request({ disableThinking: true })).not.toHaveProperty("output_config");
    expect(request({ disableThinking: true })).not.toHaveProperty("thinking");
    expect(request({ model: "kimi-for-coding" }).thinking).toEqual({ type: "enabled" });
    expect(request({ model: "kimi-for-coding" })).not.toHaveProperty("output_config");
    expect(request({ effort: "medium" })).not.toHaveProperty("output_config");
    expect(request({ effort: null }).output_config).toEqual({ effort: "max" });
  });

  test("budgets max_tokens from measured context plus new messages", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        usage: {
          inputTokens: 100,
          cacheReadInputTokens: 900,
          cacheCreationInputTokens: 0,
          outputTokens: 200,
        },
      },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ];
    expect(request({}, messages).max_tokens).toBe(1_048_576 - 1_201);
    expect(request({ model: "kimi-for-coding" }, messages).max_tokens).toBe(262_144 - 1_201);
  });

  test("estimates initial context and tools without a measured usage", () => {
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "test" }] }];
    const tools = [{ name: "Read", input_schema: { type: "object" } }];
    expect(request({}, messages).max_tokens).toBe(1_048_575);
    expect(request({}, messages, tools).max_tokens).toBe(
      1_048_575 - Math.round(JSON.stringify(tools).length / 4),
    );
  });

  test("clamps max_tokens to one when the context fills the window", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [],
        usage: {
          inputTokens: 1_100_000,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    ];
    expect(request({}, messages).max_tokens).toBe(1);
  });

  test("declares the K3 window and effort choices", () => {
    expect(MODELS.find((model) => model.id === "k3")).toMatchObject({
      contextWindow: 1_048_576,
      autoCompactTokenLimit: 1_015_576,
      efforts: ["low", "high", "max"],
      defaultEffort: "max",
    });
  });
});
