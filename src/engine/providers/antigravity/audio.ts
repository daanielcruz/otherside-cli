import type { AudioAnalysisInput, AudioAnalysisResult } from "@/engine/contract/audio-analysis.ts";
import { translateRequestAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { resolveAudioAnalysis } from "@/engine/providers/audio-analysis.ts";
import * as providers from "@/engine/providers/registry.ts";
import { type StreamRunner, streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export function audioAnalysisContext(ctx: RequestContext): RequestContext {
  return {
    provider: ctx.provider,
    model: ctx.model,
    effort: ctx.effort,
    permissionMode: ctx.permissionMode,
    cwd: ctx.cwd,
    sessionId: `${ctx.sessionId}/analyze-audio-${uuidv4()}`,
    ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
    agentic: false,
    suppressThinkingSummary: true,
  };
}

export function audioAnalysisRequest(input: AudioAnalysisInput, ctx: RequestContext): unknown {
  const body = translateRequestAntigravity(
    ctx,
    [{ role: "user", content: [{ type: "text", text: input.prompt }] }],
    [],
  );
  if (!isRecord(body) || !Array.isArray(body.contents))
    throw new Error("Audio request has no contents");
  const user = body.contents.find(
    (content: unknown) => isRecord(content) && content.role === "user",
  );
  if (!isRecord(user) || !Array.isArray(user.parts))
    throw new Error("Audio request has no user parts");
  user.parts.push({ inlineData: { mimeType: input.mediaType, data: input.data } });
  return body;
}

type ReplyStop = Extract<ProviderEvent, { kind: "message_stop" }>;

/** Why a reply is not provably complete, or nothing when it ended normally. */
function incompleteReason(stop: ReplyStop | undefined): string | undefined {
  if (stop?.stop_reason !== "stop") return `stop_reason=${stop?.stop_reason ?? "missing"}`;
  const unconfirmed = stop.unconfirmedEnd;
  if (!unconfirmed) return undefined;
  return unconfirmed.finishReason
    ? `finish reason ${unconfirmed.finishReason}`
    : "the reply ended without a finish reason";
}

/** Text from a reply that ended normally; any other end discards it as incomplete. */
export async function completeAudioAnalysis(
  events: AsyncIterable<ProviderEvent>,
  signal?: AbortSignal,
): Promise<AudioAnalysisResult> {
  let text = "";
  let stop: ReplyStop | undefined;
  for await (const event of events) {
    signal?.throwIfAborted();
    switch (event.kind) {
      case "stream_reset":
        text = "";
        stop = undefined;
        break;
      case "text_delta":
        text += event.text;
        break;
      case "message_stop":
        if (event.refusal) throw new Error(`Audio analysis refused: ${event.refusal}`);
        stop = event;
        break;
      case "error":
        throw new Error(`Audio analysis failed: ${event.error}`);
      case "quota_exhausted":
        throw new Error(`Audio analysis unavailable: ${event.message}`);
      case "tool_call_start":
      case "tool_call_complete":
        throw new Error("Audio analysis returned a tool call instead of text");
    }
  }
  signal?.throwIfAborted();
  const incomplete = incompleteReason(stop);
  if (incomplete) throw new Error(`Audio analysis incomplete (${incomplete})`);
  return { text };
}

export function createAudioAnalyzer(getProvider: (ctx: RequestContext) => StreamRunner) {
  return async function analyze(
    input: AudioAnalysisInput,
    ctx: RequestContext,
  ): Promise<AudioAnalysisResult> {
    if (ctx.provider !== "antigravity" || !resolveAudioAnalysis(ctx)) {
      throw new Error("Audio analysis is unavailable for this provider/model route");
    }
    ctx.abortSignal?.throwIfAborted();
    const analysisCtx = audioAnalysisContext(ctx);
    const body = audioAnalysisRequest(input, analysisCtx);
    return completeAudioAnalysis(
      streamWithRetry(analysisCtx, getProvider(analysisCtx), body),
      analysisCtx.abortSignal,
    );
  };
}

export const analyzeAudio = createAudioAnalyzer((ctx) => providers.get(ctx.provider));
