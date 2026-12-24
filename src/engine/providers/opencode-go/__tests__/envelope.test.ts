import { describe, expect, it } from "bun:test";
import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { projectRequest } from "@/devtools/prompt-cache-request.ts";
import { NON_VISION_IMAGE_PLACEHOLDER } from "@/engine/model/facts/capabilities.ts";
import { buildChatBody, wireBody } from "@/engine/providers/opencode-go/envelope.ts";
import {
  requestHeaders,
  sessionHeaderValue,
  userAgent,
} from "@/engine/providers/opencode-go/fingerprint.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "opencode-go",
    model: "kimi-k3.1-pro",
    effort: "high",
    permissionMode: "default",
    sessionId: "session-fixture-123",
    cwd: "/work/project",
    ...overrides,
  } as unknown as RequestContext;
}

const READ_TOOL = {
  name: "Read",
  description: "Read a file from disk.",
  input_schema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

const BASH_TOOL = {
  name: "Bash",
  description: "Execute a shell command.",
  input_schema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  },
};

const PNG_IMAGE = {
  type: "image" as const,
  source: {
    type: "base64" as const,
    media_type: "image/png" as const,
    data: "iVBORw0KGgo=",
  },
};

describe("OpenCode Go headers & fingerprint", () => {
  it("uses product-owned otherside User-Agent and deterministic x-opencode-session", () => {
    expect(userAgent()).toBe(`otherside/${OTHERSIDE_VERSION}`);
    expect(userAgent()).not.toContain("opencode");

    const mainHeaders = requestHeaders(makeCtx({ sessionId: "conv-abc" }));
    const auxHeaders = requestHeaders(makeCtx({ sessionId: "conv-abc/title" }));
    expect(mainHeaders["User-Agent"]).toBe(`otherside/${OTHERSIDE_VERSION}`);
    expect(mainHeaders["x-opencode-session"]).toBe("ses_conv-abc");
    expect(auxHeaders["x-opencode-session"]).toBe("ses_conv-abc");
    expect(sessionHeaderValue("ses_already")).toBe("ses_already");
    expect(sessionHeaderValue("")).toBeNull();
  });
});

describe("OpenCode Go envelope & model rules", () => {
  it("omits temperature and top_p on kimi-k3.1-pro, kimi-k3, and minimax-m4 even when reshaped", () => {
    for (const model of ["kimi-k3.1-pro", "kimi-k3", "minimax-m4"]) {
      const built = buildChatBody(
        makeCtx({ model }),
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        [],
      );
      expect(built).not.toHaveProperty("temperature");
      expect(built).not.toHaveProperty("top_p");

      const sent = wireBody({ ...built, temperature: 0.2, top_p: 0.9, max_tokens: 512 });
      expect(sent).not.toHaveProperty("temperature");
      expect(sent).not.toHaveProperty("top_p");
      expect(sent).not.toHaveProperty("max_tokens");
      expect(sent.max_completion_tokens).toBe(512);
    }
  });

  it("sends reasoning_effort when supported and omits it when thinking is disabled", () => {
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "solve" }] }];
    const withEffort = buildChatBody(
      makeCtx({ model: "kimi-k3.1-pro", effort: "max" }),
      messages,
      [],
    );
    expect(withEffort.reasoning_effort).toBe("max");

    const unsupportedEffort = buildChatBody(
      makeCtx({ model: "kimi-k3.1-pro", effort: "medium" }),
      messages,
      [],
    );
    expect(unsupportedEffort).not.toHaveProperty("reasoning_effort");

    const noThinking = buildChatBody(
      makeCtx({ model: "deepseek-v4.1-flash", effort: "high", disableThinking: true }),
      messages,
      [],
    );
    expect(noThinking).not.toHaveProperty("reasoning_effort");
  });

  it("replays reasoning_content on assistant tool-call turns only for matching provenance", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "check file" }] },
      {
        role: "assistant",
        producedBy: "opencode-go",
        producedModel: "kimi-k3.1-pro",
        content: [
          { type: "thinking", text: "I should read the file first." },
          { type: "tool_use", id: "call_1", name: "Read", input: { path: "a.ts" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "const x = 1;" }],
      },
      {
        role: "assistant",
        producedBy: "anthropic",
        producedModel: "claude-opus-5-5",
        content: [
          { type: "thinking", text: "Foreign reasoning must never leak." },
          { type: "text", text: "Found x = 1." },
        ],
      },
    ];

    const body = buildChatBody(makeCtx({ model: "kimi-k3.1-pro" }), messages, [READ_TOOL]);
    const firstAssistant = body.messages[1];
    const secondAssistant = body.messages[3];
    expect(firstAssistant).toMatchObject({
      role: "assistant",
      content: null,
      reasoning_content: "I should read the file first.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "Read", arguments: '{"path":"a.ts"}' },
        },
      ],
    });
    expect(secondAssistant).toEqual({
      role: "assistant",
      content: "Found x = 1.",
    });
  });

  it("encodes image_url data URLs on vision-capable models and strips images on non-vision models", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [{ type: "text", text: "Describe this screenshot." }, PNG_IMAGE],
      },
    ];

    const visionBody = buildChatBody(makeCtx({ model: "kimi-k3.1-pro" }), messages, []);
    expect(visionBody.messages[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Describe this screenshot." },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
      ],
    });

    const textOnlyBody = buildChatBody(makeCtx({ model: "deepseek-v4-pro" }), messages, []);
    expect(textOnlyBody.messages[0]).toEqual({
      role: "user",
      content: `Describe this screenshot.\n${NON_VISION_IMAGE_PLACEHOLDER}`,
    });
  });

  it("forwards Read-tool image blocks after the tool message for vision-capable models", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_img",
            content: [PNG_IMAGE],
          },
        ],
      },
    ];

    const body = buildChatBody(makeCtx({ model: "deepseek-v4.1-flash" }), messages, [READ_TOOL]);
    expect(body.messages).toEqual([
      { role: "tool", tool_call_id: "call_img", content: "[image attached]" },
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }],
      },
    ]);
  });

  it("passes through unlisted custom Go model ids cleanly", () => {
    const body = buildChatBody(
      makeCtx({ model: "custom-go-model-preview" }),
      [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      [],
    );
    expect(body.model).toBe("custom-go-model-preview");
    expect(body.max_completion_tokens).toBe(65_536);
  });

  it("maintains byte-for-byte deterministic prefix across turns for optimal prompt caching", () => {
    const tools = [READ_TOOL, BASH_TOOL];
    const ctx = makeCtx({ model: "deepseek-v4.1-flash", effort: "high" });
    const turn1Messages: Message[] = [
      { role: "system", content: [{ type: "text", text: "System prompt block A" }] },
      { role: "system", content: [{ type: "text", text: "System prompt block B" }] },
      { role: "user", content: [{ type: "text", text: "First question" }] },
    ];
    const turn2Messages: Message[] = [
      ...turn1Messages,
      {
        role: "assistant",
        producedBy: "opencode-go",
        producedModel: "deepseek-v4.1-flash",
        content: [
          { type: "thinking", text: "Thinking step 1" },
          { type: "text", text: "First answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Follow-up question" }] },
    ];

    const proj1 = projectRequest(buildChatBody(ctx, turn1Messages, tools));
    const proj2 = projectRequest(buildChatBody(ctx, turn2Messages, tools));

    expect(proj2.systemHash).toBe(proj1.systemHash);
    expect(proj2.toolsHash).toBe(proj1.toolsHash);
    expect(proj2.envelopeHash).toBe(proj1.envelopeHash);
    expect(proj2.messages.slice(0, proj1.messages.length)).toEqual(proj1.messages);
  });
});
