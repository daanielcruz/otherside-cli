import { describe, expect, it } from "bun:test";
import { PROVIDERS } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  clampTitleRequest,
  composeSessionTitle,
  SESSION_TITLE_PROMPT,
} from "@/engine/session/title/generate.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const TITLE_FORMAT = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
    additionalProperties: false,
  },
};

describe("session title messages", () => {
  it("pins the naming instructions", () => {
    expect(SESSION_TITLE_PROMPT).toMatchSnapshot();
  });

  for (const [index, { plugin }] of PROVIDERS.entries()) {
    it(`sends the naming instructions and language line through route ${index + 1}`, async () => {
      const ctx: RequestContext = {
        provider: plugin.id,
        model: "fixture-model",
        effort: null,
        permissionMode: "default",
        sessionId: "title-session",
        cwd: "/workspace/fixture",
      };
      const firstPrompt = "Corrige el error de conexión en comet.ts; token HTTP.";
      const harnesses: ComposedHarness[] = [];
      const histories: Message[][] = [];
      const requests: { ctx: RequestContext; body: unknown }[] = [];
      providers.register({
        ...plugin,
        composeMessages: (harness, history, ctx) => {
          harnesses.push(harness);
          histories.push(history);
          return plugin.composeMessages(harness, history, ctx);
        },
        translateRequest: () => ({ model: "fixture-model" }),
        startStreamAttempt: (requestCtx, body) => {
          requests.push({ ctx: requestCtx, body });
          return {
            events: (async function* () {
              yield { kind: "text_delta" as const, text: '{"title":"Comet conexión"}' };
              yield { kind: "message_stop" as const, stop_reason: "stop" as const };
            })(),
            abort: () => {},
          };
        },
      });
      try {
        expect(await composeSessionTitle(ctx, `  ${firstPrompt}\n`)).toBe("Comet conexión");
        expect(harnesses).toHaveLength(1);
        expect(harnesses[0]?.systemBlocks).toEqual([{ text: SESSION_TITLE_PROMPT }]);
        expect(histories).toEqual([
          [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `<session>\n${firstPrompt}\n</session>\n\nWrite the title in the predominant language of the session — a stray word or code token in another language doesn't change it, and neither does the English of these instructions.`,
                },
              ],
            },
          ],
        ]);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.ctx).toMatchObject({ provider: plugin.id, requestRole: "title" });
        expect(requests[0]?.body).toMatchObject({
          tools: [],
          output_config: { format: TITLE_FORMAT },
        });
      } finally {
        providers.register(plugin);
      }
    });
  }
});

describe("clampTitleRequest", () => {
  it("preserves a provider-owned request object and its identity", () => {
    class SessionRequest {
      readonly model = "fixture-model";
      readonly max_tokens = 128_000;
    }
    const request = new SessionRequest();
    const bindings = new WeakMap<object, string>([[request, "fixture-session"]]);
    const clamped = clampTitleRequest(request);
    expect(clamped).toBe(request);
    expect(clamped).toBeInstanceOf(SessionRequest);
    expect(bindings.get(clamped as SessionRequest)).toBe("fixture-session");
  });

  it("shapes a plain wire body into a capped, tool-free JSON title request", () => {
    const request = {
      max_tokens: 128_000,
      thinking: { type: "adaptive" },
      tools: [{ name: "Read" }],
    };
    const clamped = clampTitleRequest(request) as Record<string, unknown>;
    expect(clamped).not.toBe(request);
    expect(clamped.max_tokens).toBe(32_000);
    expect(clamped.thinking).toEqual({ type: "disabled" });
    expect(clamped.tools).toEqual([]);
    expect(clamped.output_config).toBeDefined();
    expect(request.max_tokens).toBe(128_000);
  });

  it("asks a model that keeps thinking on at a low effort, leaving thinking to the server", () => {
    const request = { model: "claude-haiku-5-5", max_tokens: 128_000, tools: [{ name: "Read" }] };
    const clamped = clampTitleRequest(request) as Record<string, unknown>;
    expect(clamped.max_tokens).toBe(128_000);
    expect(clamped).not.toHaveProperty("thinking");
    expect(clamped).not.toHaveProperty("temperature");
    expect(clamped.tools).toEqual([]);
    expect(clamped.output_config).toMatchObject({
      effort: "medium",
      format: { type: "json_schema" },
    });
  });

  it("shapes a Responses API wire body using text.format without injecting thinking or output_config", () => {
    const request = {
      model: "muse-wonder-1.0",
      store: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      tools: [{ type: "function", name: "Read" }],
      tool_choice: "auto",
      text: { verbosity: "low" },
    };
    const clamped = clampTitleRequest(request) as Record<string, unknown>;
    expect(clamped.tools).toEqual([]);
    expect(clamped).not.toHaveProperty("tool_choice");
    expect(clamped).not.toHaveProperty("thinking");
    expect(clamped).not.toHaveProperty("output_config");
    expect(clamped.text).toEqual({
      verbosity: "low",
      format: {
        type: "json_schema",
        name: "response",
        strict: true,
        schema: TITLE_FORMAT.schema,
      },
    });
  });
});
