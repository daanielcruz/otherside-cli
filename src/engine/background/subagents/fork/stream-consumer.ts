import { requestFailureOf } from "@/engine/queue/runtime/turn/turn-ending.ts";
import type { UsageSnapshot } from "@/engine/session/compact/token-count.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { classifyError, classifyProviderError } from "@/engine/transport/errors.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { type RequestFailure, RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { ForkEventSink, ProviderEvent } from "@/kernel/std/types/events.ts";
import {
  type AssistantPhase,
  type AssistantTextRun,
  appendAssistantTextRun,
  applyAssistantTextPhase,
  type HostedToolCompletion,
  persistedTextRuns,
  type ToolCall,
} from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { iterateWithAbortSignal } from "./abort.ts";
import type { SidechainRecord, SubagentResult } from "./types.ts";

export type ForkStreamOutcome =
  | { kind: "finished"; result: SubagentResult }
  // The provider refused the request because the transcript no longer fits;
  // the loop decides whether compacting can recover it.
  | { kind: "context_full"; error: string; meta?: ErrorMeta | undefined }
  | {
      kind: "ready";
      text: string;
      textRuns: Array<{ text: string; phase?: AssistantPhase }>;
      thinking: string;
      thinkingSignature: string;
      toolCalls: ToolCall[];
      hostedTools: HostedToolCompletion[];
      stopReason: string;
      refusalExplanation: string | undefined;
      usage: UsageSnapshot;
    };

export async function consumeForkStream(args: {
  stream: AsyncIterable<ProviderEvent>;
  streamSignal?: AbortSignal | undefined;
  ctx: RequestContext;
  forkId: string;
  parentRef: { parentToolCallId?: string };
  emit: (event: Parameters<ForkEventSink>[0]) => void;
  finish: (event: Parameters<ForkEventSink>[0], result: SubagentResult) => Promise<SubagentResult>;
  appendSidechainRecord: (record: SidechainRecord) => void;
}): Promise<ForkStreamOutcome> {
  let text = "";
  const textRuns: AssistantTextRun[] = [];
  let thinking = "";
  let thinkingSignature = "";
  const toolCalls: ToolCall[] = [];
  const hostedTools: HostedToolCompletion[] = [];
  let stopReason = "stop";
  let refusalExplanation: string | undefined;
  const usage: UsageSnapshot = {
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };

  let emittedThinking = false;
  const events =
    args.streamSignal === undefined
      ? args.stream
      : iterateWithAbortSignal(args.stream, args.streamSignal);
  try {
    for await (const ev of events) {
      if (args.ctx.abortSignal?.aborted) throw new AbortError();
      if (ev.kind === "text_delta") {
        const startsReply = text.length === 0 && ev.text.length > 0;
        text += ev.text;
        appendAssistantTextRun(textRuns, ev);
        args.emit({
          kind: "fork_text_delta",
          forkId: args.forkId,
          text: ev.text,
          ...(startsReply ? { startsReply } : {}),
          ...args.parentRef,
        });
      } else if (ev.kind === "text_phase") {
        applyAssistantTextPhase(textRuns, ev.itemId, ev.phase);
      } else if (ev.kind === "thinking_delta") {
        thinking += ev.text;
        if (!emittedThinking) {
          emittedThinking = true;
          args.emit({
            kind: "fork_thinking_delta",
            forkId: args.forkId,
            ...args.parentRef,
          });
        }
      } else if (ev.kind === "thinking_signature") {
        thinkingSignature = ev.signature;
      } else if (ev.kind === "tool_call_complete") {
        if (ev.serverHandled && ev.serverResult) {
          hostedTools.push({ id: ev.id, name: ev.name, input: ev.input, result: ev.serverResult });
          args.emit({
            kind: "fork_tool_dispatch_start",
            forkId: args.forkId,
            toolCallId: ev.id,
            toolName: ev.name,
            input: ev.input,
            ...args.parentRef,
          });
          args.emit({
            kind: "fork_tool_dispatch_complete",
            forkId: args.forkId,
            toolCallId: ev.id,
            toolName: ev.name,
            ...ev.serverResult,
            ...args.parentRef,
          });
        } else if (!ev.serverHandled) {
          toolCalls.push({ id: ev.id, name: ev.name, input: ev.input });
        }
      } else if (ev.kind === "message_stop") {
        stopReason = ev.stop_reason;
        if (ev.refusal !== undefined) refusalExplanation = ev.refusal;
      } else if (ev.kind === "usage") {
        updateUsage(usage, ev);
        emitUsageSnapshot(args, usage);
      } else if (ev.kind === "turn_notice") {
        args.emit({ ...ev, forkId: args.forkId, ...args.parentRef });
      } else if (ev.kind === "retry_status") {
        args.emit({
          kind: "fork_retry_status",
          forkId: args.forkId,
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          reason: ev.reason,
          ...args.parentRef,
        });
      } else if (ev.kind === "stream_reset") {
        args.emit({
          kind: "fork_stream_reset",
          forkId: args.forkId,
          discardedChars: text.length,
          ...args.parentRef,
        });
        text = "";
        textRuns.length = 0;
        thinking = "";
        thinkingSignature = "";
        toolCalls.length = 0;
        hostedTools.length = 0;
        stopReason = "stop";
        refusalExplanation = undefined;
        delete usage.contextTokens;
      } else if (ev.kind === "quota_exhausted") {
        return await finishQuotaExhausted(args, ev);
      } else if (ev.kind === "error") {
        if (requestFailureOf(ev.meta) === "context_full") {
          return { kind: "context_full", error: ev.error, meta: ev.meta };
        }
        if (ev.meta?.truncatedAfterOutput && text.length > 0) {
          args.appendSidechainRecord({
            type: "assistant_message",
            ts: nowIso(),
            content: text,
            textRuns: persistedTextRuns(textRuns),
            provider: args.ctx.provider,
            model: args.ctx.model,
            ...(thinking ? { thinking } : {}),
          });
          args.appendSidechainRecord({
            type: "api_error",
            ts: nowIso(),
            content: ev.meta.displayText ?? ev.error,
            error: ev.meta.errorClass,
            provider: args.ctx.provider,
            model: args.ctx.model,
            truncatedAfterOutput: true,
          });
          return {
            kind: "finished",
            result: await finishForkError({ ...args, partialOutput: text }, ev.error, ev.meta),
          };
        }
        return { kind: "finished", result: await finishForkError(args, ev.error, ev.meta) };
      }
    }
    return {
      kind: "ready",
      text,
      textRuns: persistedTextRuns(textRuns),
      thinking,
      thinkingSignature,
      toolCalls,
      hostedTools,
      stopReason,
      refusalExplanation,
      usage,
    };
  } catch (err) {
    return handleStreamError(args, err);
  }
}

/** Ends the fork on a provider error it does not recover from. */
export function finishForkError(
  args: Pick<Parameters<typeof consumeForkStream>[0], "finish" | "forkId" | "parentRef"> & {
    partialOutput?: string;
  },
  error: string,
  meta?: ErrorMeta,
): Promise<SubagentResult> {
  const output = args.partialOutput ?? `fork error: ${error}`;
  return args.finish(
    {
      kind: "fork_complete",
      forkId: args.forkId,
      output,
      isError: true,
      ...(meta ? { failure: requestFailureOf(meta) } : {}),
      ...args.parentRef,
    },
    { output, isError: true, requestError: { message: error, ...(meta ? { meta } : {}) } },
  );
}

function updateUsage(usage: UsageSnapshot, ev: Extract<ProviderEvent, { kind: "usage" }>): void {
  if (ev.inputTokens !== undefined) usage.inputTokens = ev.inputTokens;
  if (ev.outputTokens !== undefined) usage.outputTokens = ev.outputTokens;
  if (ev.thoughtTokens !== undefined) usage.thoughtTokens = ev.thoughtTokens;
  if (ev.contextTokens !== undefined) usage.contextTokens = ev.contextTokens;
  if (ev.cacheCreationInputTokens !== undefined)
    usage.cacheCreationInputTokens = ev.cacheCreationInputTokens;
  if (ev.cacheReadInputTokens !== undefined) usage.cacheReadInputTokens = ev.cacheReadInputTokens;
}

function emitUsageSnapshot(
  args: {
    forkId: string;
    ctx: RequestContext;
    emit: (event: Parameters<ForkEventSink>[0]) => void;
    parentRef: { parentToolCallId?: string };
  },
  usage: UsageSnapshot,
): void {
  args.emit({
    kind: "fork_usage",
    forkId: args.forkId,
    provider: args.ctx.provider,
    model: args.ctx.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    thoughtTokens: usage.thoughtTokens ?? 0,
    cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
    cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
    isSnapshot: true,
    ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
    ...args.parentRef,
  });
}

// A limit the retries outlasted may also be an overload; the classification says which.
function quotaExhaustedFailure(
  ev: Extract<ProviderEvent, { kind: "quota_exhausted" }>,
): RequestFailure {
  if (ev.meta !== undefined) return requestFailureOf(ev.meta);
  return ev.reason === "rate_limited" ? "rate_limited" : "usage_limit";
}

export async function finishQuotaExhausted(
  args: Pick<Parameters<typeof consumeForkStream>[0], "emit" | "finish" | "forkId" | "parentRef">,
  ev: Extract<ProviderEvent, { kind: "quota_exhausted" }>,
): Promise<Extract<ForkStreamOutcome, { kind: "finished" }>> {
  args.emit({
    kind: "fork_quota_exhausted",
    forkId: args.forkId,
    provider: ev.provider,
    model: ev.model,
    resetEpochMs: ev.resetEpochMs,
    message: ev.message,
    ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
    ...args.parentRef,
  });
  const output = ev.message;
  const quotaExhausted = {
    provider: ev.provider,
    model: ev.model,
    resetEpochMs: ev.resetEpochMs,
    message: ev.message,
    ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
  };
  return {
    kind: "finished",
    result: await args.finish(
      {
        kind: "fork_complete",
        forkId: args.forkId,
        output,
        isError: true,
        failure: quotaExhaustedFailure(ev),
        ...args.parentRef,
      },
      {
        output,
        isError: true,
        quotaExhausted,
        requestError: { message: ev.message, ...(ev.meta ? { meta: ev.meta } : {}) },
      },
    ),
  };
}

async function handleStreamError(
  args: Parameters<typeof consumeForkStream>[0],
  err: unknown,
): Promise<ForkStreamOutcome> {
  if (args.ctx.abortSignal?.aborted) {
    throw new AbortError();
  }
  const msg = err instanceof Error ? err.message : String(err);
  const meta =
    err instanceof RequestRetryExhaustedError
      ? err.meta
      : classifyError({
          err,
          decision: classifyProviderError(err, {
            provider: args.ctx.provider,
            model: args.ctx.model,
          }),
          provider: args.ctx.provider,
          model: args.ctx.model,
          attempt: 1,
          source: "stream-retry",
        });
  if (requestFailureOf(meta) === "context_full") return { kind: "context_full", error: msg, meta };
  args.appendSidechainRecord({
    type: "api_error",
    ts: nowIso(),
    content: msg,
    error: meta.errorClass,
    provider: args.ctx.provider,
    model: args.ctx.model,
  });
  return {
    kind: "finished",
    result: await finishForkError(args, msg, meta),
  };
}
