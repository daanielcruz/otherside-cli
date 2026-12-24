import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AudioAnalysisInput } from "@/engine/contract/audio-analysis.ts";
import {
  getProviderConfig,
  registerProviderConfig,
  unregisterProviderConfig,
} from "@/engine/contract/registry.ts";
import {
  audioAnalysisContext,
  audioAnalysisRequest,
  completeAudioAnalysis,
  createAudioAnalyzer,
} from "@/engine/providers/antigravity/audio.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import { resolveAntigravityModel } from "@/engine/providers/antigravity/models.ts";
import { translateResponseAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { resolveAudioAnalysis } from "@/engine/providers/audio-analysis.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const ctx: RequestContext = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  effort: "high",
  sessionId: "audio-test",
  cwd: "/workspace",
  permissionMode: "default",
};
const input: AudioAnalysisInput = {
  data: "YXVkaW8=",
  mediaType: "audio/mpeg",
  prompt: "Transcribe exactly.",
};
let saved: ReturnType<typeof getProviderConfig>;
beforeEach(() => {
  saved = getProviderConfig("antigravity");
  registerProviderConfig(config);
});
afterEach(() => {
  if (saved) registerProviderConfig(saved);
  else unregisterProviderConfig("antigravity");
});

async function* events(...items: ProviderEvent[]): AsyncIterable<ProviderEvent> {
  yield* items;
}
function response(finishReason?: string): AsyncIterable<ProviderEvent> {
  return translated({
    content: { parts: [{ text: "Transcript." }] },
    ...(finishReason ? { finishReason } : {}),
  });
}
async function* translated(...candidates: unknown[]): AsyncIterable<ProviderEvent> {
  for await (const event of translateResponseAntigravity(sse(candidates))) {
    if (event.kind !== "parsed_frame") yield event;
  }
}
async function* sse(candidates: unknown[]): AsyncIterable<Uint8Array> {
  for (const candidate of candidates) {
    yield new TextEncoder().encode(
      `data: ${JSON.stringify({ response: { candidates: [candidate] } })}\n\n`,
    );
  }
}

describe("audio analysis capability", () => {
  test("is offered on every Gemini 4 Carbon model id", () => {
    expect(config.audioAnalysis?.models).toEqual([
      "gemini-4-carbon",
      "gemini-4-carbon-high",
      "gemini-4-carbon-medium",
      "gemini-4-carbon-low",
    ]);
  });
  test.each([
    "gemini-4-hydrogen",
    "gemini-4-neon",
    "gemini-4-argon",
    "gemini-4-argon-medium",
  ])("is not offered on %s", (model) => {
    expect(resolveAudioAnalysis({ ...ctx, model })).toBeUndefined();
  });
  test("allows only the exact registered model ids on their provider", () => {
    for (const model of config.audioAnalysis?.models ?? []) {
      expect(resolveAudioAnalysis({ ...ctx, model })).toBe(config.audioAnalysis);
      expect(resolveAudioAnalysis({ provider: "codex", model })).toBeUndefined();
    }
    for (const model of [
      "claude-opus-5-5",
      "gemini-4-carbon-high-extra",
      "prefix-gemini-4-carbon",
    ]) {
      expect(resolveAudioAnalysis({ ...ctx, model })).toBeUndefined();
    }
    expect(resolveAudioAnalysis(undefined)).toBeUndefined();
  });
  test("isolates request identity and drops parent history and special roles", () => {
    const parent: RequestContext = {
      ...ctx,
      cacheRole: "title",
      requestRole: "title",
      parentMessages: [],
      agentOwnerId: "parent",
      disableThinking: true,
      isCompaction: true,
    };
    const first = audioAnalysisContext(parent);
    expect(first.sessionId).not.toBe(audioAnalysisContext(parent).sessionId);
    expect(first.effort).toBe("high");
    expect(first.parentMessages).toBeUndefined();
    expect(first.cacheRole).toBeUndefined();
    expect(first.requestRole).toBeUndefined();
    expect(first.agentOwnerId).toBeUndefined();
    expect(first.disableThinking).toBeUndefined();
    expect(parent.sessionId).toBe(ctx.sessionId);
  });
  test.each([
    "low",
    "medium",
    "high",
  ] as const)("keeps %s effort and places media only in private user parts", (effort) => {
    const body = audioAnalysisRequest(input, audioAnalysisContext({ ...ctx, effort }));
    expect(body).toMatchObject({
      contents: [
        {
          role: "user",
          parts: [
            { text: input.prompt },
            { inlineData: { mimeType: "audio/mpeg", data: input.data } },
          ],
        },
      ],
      generationConfig: {
        thinkingConfig: { thinkingLevel: effort.toUpperCase(), includeThoughts: false },
      },
      labels: { last_step_index: "0" },
    });
    expect(JSON.stringify(body)).not.toContain("functionResponse");
    expect(JSON.stringify(body)).not.toContain("functionCall");
  });
  test.each([
    "low",
    "medium",
    "high",
  ] as const)("asks Gemini 4 Carbon at %s effort with its 262144-token output cap", (effort) => {
    const context = audioAnalysisContext({ ...ctx, effort });
    expect(resolveAntigravityModel(context.model, context.effort).wireModel).toBe(
      `gemini-4-carbon-${effort}`,
    );
    expect(audioAnalysisRequest(input, context)).toMatchObject({
      generationConfig: { maxOutputTokens: 262144 },
    });
  });
  test.each(["high", "medium", "low"])("preserves the explicit %s model alias", (level) => {
    const model = `gemini-4-carbon-${level}`;
    const context = audioAnalysisContext({ ...ctx, model, effort: null });
    expect(context.model).toBe(model);
    expect(context.effort).toBeNull();
    expect(audioAnalysisRequest(input, context)).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: level.toUpperCase() } },
    });
  });
  test("uses the existing stream retry pipeline without real credentials", async () => {
    let observed: RequestContext | undefined;
    const analyze = createAudioAnalyzer(() => ({
      startStreamAttempt: (context, body) => {
        observed = context;
        expect(body).toHaveProperty("contents");
        return {
          events: events(
            { kind: "text_delta", text: "Complete." },
            { kind: "message_stop", stop_reason: "stop" },
          ),
          abort: () => {},
        };
      },
      recoverableError: () => ({ kind: "fail", reason: "test failure" }),
    }));
    expect(await analyze(input, ctx)).toEqual({ text: "Complete." });
    expect(observed?.model).toBe(ctx.model);
    expect(observed?.effort).toBe(ctx.effort);
    expect(observed?.sessionId).not.toBe(ctx.sessionId);
    await expect(analyze(input, { ...ctx, provider: "codex" })).rejects.toThrow("route");
  });
});

describe("complete audio response", () => {
  test("accepts a complete translated SSE response", async () => {
    expect(await completeAudioAnalysis(response("STOP"))).toEqual({ text: "Transcript." });
  });
  test("rejects translated truncated SSE instead of returning its partial transcript", async () => {
    await expect(completeAudioAnalysis(response())).rejects.toThrow();
  });
  test.each(["MAX_TOKENS", "SAFETY"])("rejects translated %s termination", async (reason) => {
    await expect(completeAudioAnalysis(response(reason))).rejects.toThrow();
  });
  test.each([
    "OTHER",
    "LANGUAGE",
    "AN_UNLISTED_REASON",
  ])("rejects a reply the service ended with %s, which proves no normal end", async (reason) => {
    await expect(completeAudioAnalysis(response(reason))).rejects.toThrow(
      `incomplete (finish reason ${reason})`,
    );
  });
  test("rejects a body that carried only a thought signature", async () => {
    await expect(
      completeAudioAnalysis(translated({ content: { parts: [{ thoughtSignature: "c2ln" }] } })),
    ).rejects.toThrow("incomplete (the reply ended without a finish reason)");
  });
  test("rejects an empty body", async () => {
    await expect(completeAudioAnalysis(translated())).rejects.toThrow("incomplete");
  });
  test("returns the text of a translated reply split across frames", async () => {
    expect(
      await completeAudioAnalysis(
        translated(
          { content: { parts: [{ text: "Part one, " }] } },
          { content: { parts: [{ text: "part two." }] }, finishReason: "STOP" },
        ),
      ),
    ).toEqual({ text: "Part one, part two." });
  });
  test("discards text from an attempt reset before success", async () => {
    expect(
      await completeAudioAnalysis(
        events(
          { kind: "text_delta", text: "Old partial." },
          { kind: "stream_reset", reason: "retry", attempt: 2 },
          { kind: "text_delta", text: "Complete." },
          { kind: "message_stop", stop_reason: "stop" },
        ),
      ),
    ).toEqual({ text: "Complete." });
  });
  test.each([
    "max_tokens",
    "refusal",
    "tool_use",
    "length",
    "end_turn",
  ])("rejects a partial %s completion", async (stop_reason) => {
    await expect(
      completeAudioAnalysis(
        events({ kind: "text_delta", text: "Partial" }, { kind: "message_stop", stop_reason }),
      ),
    ).rejects.toThrow("incomplete");
  });
  test("rejects refusal even with text and a normal stop reason", async () => {
    await expect(
      completeAudioAnalysis(
        events(
          { kind: "text_delta", text: "Partial" },
          { kind: "message_stop", stop_reason: "stop", refusal: "blocked" },
        ),
      ),
    ).rejects.toThrow("refused");
  });
  test("rejects errors after partial text", async () => {
    await expect(
      completeAudioAnalysis(
        events({ kind: "text_delta", text: "Partial" }, { kind: "error", error: "failed" }),
      ),
    ).rejects.toThrow("failed");
  });
  test("rejects a stream ending without a stop", async () => {
    await expect(
      completeAudioAnalysis(events({ kind: "text_delta", text: "Partial" })),
    ).rejects.toThrow("missing");
  });
  test("rejects a stop that does not confirm a normal end", async () => {
    await expect(
      completeAudioAnalysis(
        events(
          { kind: "text_delta", text: "Partial" },
          { kind: "message_stop", stop_reason: "stop", unconfirmedEnd: { finishReason: "OTHER" } },
        ),
      ),
    ).rejects.toThrow("incomplete");
  });
  test("honors cancellation, including cancellation after the last event", async () => {
    const controller = new AbortController();
    async function* cancelled(): AsyncIterable<ProviderEvent> {
      yield { kind: "text_delta", text: "Partial" };
      yield { kind: "message_stop", stop_reason: "stop" };
      controller.abort();
    }
    await expect(completeAudioAnalysis(cancelled(), controller.signal)).rejects.toThrow();
  });
});
