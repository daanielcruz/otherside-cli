import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CodexRequestMetadata } from "@/engine/providers/codex/metadata.ts";
import { translateRequestCodex } from "@/engine/providers/codex/translate.ts";
import { buildWsFrame } from "@/engine/providers/codex/transport/ws-frames.ts";
import { normalizeGrokBody } from "@/engine/providers/xai/normalize.ts";
import { translateRequestGrok } from "@/engine/providers/xai/translate.ts";
import {
  clampVerdictRequest,
  stopBlockCapReached,
  stopBlockCapText,
  truncateTranscriptForEvaluator,
} from "@/engine/queue/runtime/stop-hook-classifier.ts";
import { estimateConversationTokens } from "@/engine/session/compact/token-count.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

describe("the stop block cap", () => {
  let previousCap: string | undefined;

  beforeEach(() => {
    previousCap = process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP;
    delete process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP;
  });

  afterEach(() => {
    if (previousCap === undefined) delete process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP;
    else process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP = previousCap;
  });

  test("overrides the ninth consecutive block by default", () => {
    expect(stopBlockCapReached(8)).toBe(false);
    expect(stopBlockCapReached(9)).toBe(true);
  });

  test("follows a cap set in the environment", () => {
    process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP = "2";
    expect(stopBlockCapReached(2)).toBe(false);
    expect(stopBlockCapReached(3)).toBe(true);
  });

  test("never overrides when the cap is zero or less", () => {
    for (const cap of ["0", "-1"]) {
      process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP = cap;
      expect(stopBlockCapReached(1_000)).toBe(false);
    }
  });

  test("tells the reader the turn ended and how to raise the cap", () => {
    expect(stopBlockCapText(9)).toBe(
      "A hook blocked the turn from ending 9 consecutive times — overriding and ending turn. " +
        "For Stop/SubagentStop hooks, check stop_hook_active in the input and return success while it's true. " +
        "Set OTHERSIDE_STOP_HOOK_BLOCK_CAP to raise this limit.",
    );
  });
});

describe("truncateTranscriptForEvaluator", () => {
  test("drops earlier API rounds when the transcript exceeds the evaluator budget and prepends the omission notice", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "a".repeat(8_000) }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "b".repeat(8_000) }] },
      { role: "user", content: [{ type: "text", text: "recent user prompt" }] },
      { id: "a2", role: "assistant", content: [{ type: "text", text: "recent assistant reply" }] },
    ];
    const truncated = truncateTranscriptForEvaluator(messages, 500);
    expect(truncated.length).toBe(2);
    expect(JSON.stringify(truncated[0])).toContain(
      "Earlier conversation truncated to fit the hook evaluator's context window — 3 earlier messages omitted.",
    );
    expect(truncated[1]).toEqual(messages[3]);
  });

  test("preserves Gemini thinkingConfig budget without zeroing it out", () => {
    const clamped = clampVerdictRequest({
      contents: [],
      generationConfig: {
        maxOutputTokens: 65536,
        thinkingConfig: { includeThoughts: false, thinkingBudget: 1000 },
      },
      tools: [{ name: "t" }],
    }) as { generationConfig: { thinkingConfig: Record<string, unknown> }; tools: unknown[] };
    expect(clamped.generationConfig.thinkingConfig).toEqual({
      includeThoughts: false,
      thinkingBudget: 1000,
    });
    expect(clamped.tools).toEqual([]);
  });

  test("keeps short transcripts unchanged when already within budget", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "short user message" }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "short reply" }] },
    ];
    const result = truncateTranscriptForEvaluator(messages, 1_000);
    expect(result).toBe(messages);
  });

  test("accounts for the omission notice when checking whether rounds fit in budget", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "x".repeat(4_000) }] },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "y".repeat(1_800) }] },
      { id: "a2", role: "assistant", content: [{ type: "text", text: "z".repeat(160) }] },
    ];
    // Round a1 (450 tokens) + round a2 (40 tokens) = 490 tokens <= 500,
    // but adding the omission notice (~72 tokens) would exceed 500 unless reserved.
    const truncated = truncateTranscriptForEvaluator(messages, 500);
    expect(estimateConversationTokens(truncated)).toBeLessThanOrEqual(500);
  });

  test("truncates resumed messages reconstructed via sessionRecordsToMessages", () => {
    const records: SessionRecord[] = Array.from({ length: 12 }, (_, index) =>
      index % 2 === 0
        ? {
            type: "user_message",
            ts: "2026-01-01T00:00:00Z",
            uuid: `user-${index}`,
            content: "fixture text ".repeat(8_000),
          }
        : {
            type: "assistant_message",
            ts: "2026-01-01T00:00:00Z",
            uuid: `assistant-${index}`,
            content: "fixture reply ".repeat(8_000),
          },
    );
    const messages = sessionRecordsToMessages(records);
    const trimmed = truncateTranscriptForEvaluator(messages, 64_000);
    expect(estimateConversationTokens(trimmed)).toBeLessThanOrEqual(64_000);
  });

  test("bounds an oversized final round into a safe textual excerpt without mutating the session", () => {
    const sentinelBase64 = "BASE64_SENTINEL_PAYLOAD_999";
    const sentinelSignature = "SIGNATURE_SENTINEL_888";
    const tailEmoji = "😀".repeat(40);
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "older prompt" }] },
      {
        id: "recent",
        role: "assistant",
        content: [
          { type: "thinking", text: "reasoning step", signature: sentinelSignature },
          {
            type: "tool_use",
            id: "call-oversized",
            name: "Bash",
            input: { command: "bun test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call-oversized",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: sentinelBase64 },
                dimensions: { originalWidth: 100, originalHeight: 50 },
              },
              { type: "text", text: `${"x".repeat(300_000)}\n${tailEmoji} final tail marker` },
            ],
          },
        ],
      },
    ];
    const snapshot = structuredClone(messages);
    const result64k = truncateTranscriptForEvaluator(messages, 64_000);
    const result32k = truncateTranscriptForEvaluator(messages, 32_000);

    expect(messages).toEqual(snapshot);
    const tokens64k = estimateConversationTokens(result64k);
    const tokens32k = estimateConversationTokens(result32k);
    expect(tokens64k).toBeLessThanOrEqual(64_000);
    expect(tokens32k).toBeLessThanOrEqual(32_000);
    expect(tokens32k).toBeLessThan(tokens64k);

    const serialized = JSON.stringify(result32k);
    expect(serialized).toContain("insufficient evidence in transcript");
    expect(serialized).toContain("Bash");
    expect(serialized).toContain("call-oversized");
    expect(serialized).toContain("[image: image/png 100x50]");
    expect(serialized).toContain("final tail marker");
    expect(serialized).not.toContain(sentinelBase64);
    expect(serialized).not.toContain(sentinelSignature);

    // No raw tool_use or tool_result blocks in the excerpted round, preventing orphan tool_results.
    const blockTypes = result32k.flatMap((m) => m.content.map((b) => b.type));
    expect(blockTypes.every((t) => t === "text")).toBe(true);

    // Ensure no lone UTF-16 surrogates exist in any text block.
    for (const msg of result32k) {
      for (const block of msg.content) {
        if (block.type === "text") {
          expect(block.text.isWellFormed()).toBe(true);
        }
      }
    }
  });

  test("emits native Responses text.format json_schema that survives normalizeGrokBody and buildWsFrame", () => {
    const baseCtx: RequestContext = {
      provider: "xai",
      model: "grok-4.7",
      sessionId: "schema-session",
      cwd: "/workspace",
      agentic: false,
      effort: null,
      disableThinking: true,
      permissionMode: "default",
    };
    const conversation: Message[] = [
      { role: "user", content: [{ type: "text", text: "check goal" }] },
    ];
    const grokTranslated = translateRequestGrok(baseCtx, conversation, [
      { name: "Read", description: "read", input_schema: { type: "object", properties: {} } },
    ]);
    const grokClamped = clampVerdictRequest(grokTranslated) as Record<string, unknown>;
    expect(grokClamped.output_config).toBeUndefined();
    expect(grokClamped.thinking).toBeUndefined();
    expect(grokClamped.tool_choice).toBeUndefined();
    const xaiWire = normalizeGrokBody(grokClamped) as {
      text?: { format?: { type?: string; schema?: { required?: string[] } } };
      tool_choice?: unknown;
      output_config?: unknown;
      thinking?: unknown;
    };
    expect(xaiWire.text?.format?.type).toBe("json_schema");
    expect(xaiWire.text?.format?.schema?.required).toEqual(["ok", "reason"]);
    expect(xaiWire.tool_choice).toBeUndefined();
    expect(xaiWire.output_config).toBeUndefined();
    expect(xaiWire.thinking).toBeUndefined();

    const codexTranslated = translateRequestCodex(
      { ...baseCtx, provider: "codex", model: "gpt-6-astra" },
      conversation,
      [{ name: "Read", description: "read", input_schema: { type: "object", properties: {} } }],
    );
    const codexClamped = clampVerdictRequest(codexTranslated, "codex") as Record<string, unknown>;
    expect(codexClamped.output_config).toBeUndefined();
    expect(codexClamped.thinking).toBeUndefined();
    expect(codexClamped.tool_choice).toBeUndefined();
    const codexFrame = buildWsFrame(codexClamped, {
      clientMetadata: {},
    } as unknown as CodexRequestMetadata) as {
      text?: {
        verbosity?: string;
        format?: {
          type?: string;
          strict?: boolean;
          schema?: { required?: string[]; properties?: Record<string, unknown> };
        };
      };
      tool_choice?: unknown;
    };
    expect(codexFrame.text?.verbosity).toBe("low");
    expect(codexFrame.text?.format?.type).toBe("json_schema");
    expect(codexFrame.text?.format?.strict).toBe(true);
    expect(codexFrame.text?.format?.schema).toMatchObject({
      properties: { impossible: { type: ["boolean", "null"] } },
    });
    expect(codexFrame.tool_choice).toBeUndefined();
  });

  test("a strict Codex verdict schema ends on the reason, so the model closes it where the prompt's examples do", () => {
    const ctx: RequestContext = {
      provider: "codex",
      model: "gpt-6-luna",
      sessionId: "schema-session",
      cwd: "/workspace",
      agentic: false,
      effort: null,
      disableThinking: true,
      permissionMode: "default",
    };
    const conversation: Message[] = [
      { role: "user", content: [{ type: "text", text: "check goal" }] },
    ];
    const codexClamped = clampVerdictRequest(
      translateRequestCodex(ctx, conversation, []),
      "codex",
    ) as { text?: { format?: { schema?: { required?: string[]; properties?: object } } } };
    const schema = codexClamped.text?.format?.schema;
    expect(Object.keys(schema?.properties ?? {})).toEqual(["ok", "impossible", "reason"]);
    expect(schema?.required).toEqual(["ok", "impossible", "reason"]);
  });
});
