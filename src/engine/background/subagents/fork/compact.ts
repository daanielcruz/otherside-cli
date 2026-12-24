import { STRUCTURED_OUTPUT_FORCING_INSTRUCTION } from "@/engine/background/subagents/structured-output.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { QuotaExhaustedError } from "@/engine/providers/_shared/retry.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  computeUsedContextTokens,
  resolveCompactWindow,
} from "@/engine/queue/runtime/compact/support.ts";
import {
  modelAutoCompactTrigger,
  modelBlockingCeiling,
  providerCompactOutputLimit,
} from "@/engine/session/compact/index.ts";
import {
  applyTokenBasedMicroCompact,
  MICRO_COMPACT_CLEARED_MESSAGE,
} from "@/engine/session/compact/micro.ts";
import {
  buildPostCompactRehydration,
  collectImageBlocks,
  POST_COMPACT_MAX_IMAGES,
} from "@/engine/session/compact/rehydration.ts";
import { summarizeConversation } from "@/engine/session/compact/summary.ts";
import type { UsageSnapshot } from "@/engine/session/compact/token-count.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import { restoreToolOutputArchive } from "@/engine/tool-output-archive/index.ts";
import { readSetClearExcept } from "@/engine/tools/builtins/read/state.ts";
import { activeDeferredToolNames } from "@/engine/tools/deferred.ts";
import type { ProviderToolDeclaration } from "@/engine/translator/index.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import {
  compactSummaryUserMessage,
  renderCompactSummary,
  summarizesVoiceCallTalk,
} from "@/harness/routines/compact/index.ts";
import { AbortError, isAbortError } from "@/kernel/std/stream/abort.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { SidechainRecord } from "./types.ts";

type QuotaExhaustedEvent = Extract<ProviderEvent, { kind: "quota_exhausted" }>;

export interface CompactForkOptions {
  harness?: ComposedHarness | null | undefined;
  forkId?: string | undefined;
  needsStructuredOutput?: boolean | undefined;
  appendSidechainRecord?: ((record: SidechainRecord) => void) | undefined;
  onCompactUsage?: ((usage: UsageSnapshot) => void) | undefined;
}

// Mirrors the main session's pre-send overflow guard (checkContextOverflow):
// a fork transcript at or past this ceiling cannot be sent, even after
// maybeCompactFork has had a chance to run, so the loop must stop instead of
// forwarding the request and taking a raw provider 400.
export function isForkOverBlockingLimit(
  fork: Message[],
  ctx: RequestContext,
  lastUsage: UsageSnapshot | null,
): boolean {
  const model = findModel({ provider: ctx.provider, model: ctx.model });
  if (!model) return false;
  const window = resolveCompactWindow(model);
  const maxOutputTokens = providerCompactOutputLimit({ provider: ctx.provider, model: ctx.model });
  const limit = modelBlockingCeiling({ model, window, maxOutputTokens });
  const used = computeUsedContextTokens(fork, lastUsage, ctx.provider, ctx.model);
  return used >= limit;
}

export function maybeMicroCompactFork(
  fork: Message[],
  ctx: RequestContext,
  lastUsage: UsageSnapshot | null,
  appendSidechainRecord: (record: SidechainRecord) => void,
): void {
  const model = findModel({ provider: ctx.provider, model: ctx.model });
  if (!model) return;
  const window = resolveCompactWindow(model);
  const maxOutputTokens = providerCompactOutputLimit({ provider: ctx.provider, model: ctx.model });
  const threshold = modelAutoCompactTrigger({
    model,
    window,
    maxOutputTokens,
    provider: ctx.provider,
  });
  const usedTokens = computeUsedContextTokens(fork, lastUsage, ctx.provider, ctx.model);
  const outcome = applyTokenBasedMicroCompact({
    messages: fork,
    usedTokens,
    threshold,
  });
  if (outcome?.clearedToolUseIds) {
    for (const id of outcome.clearedToolUseIds) {
      appendSidechainRecord({
        type: "content_replacement",
        ts: nowIso(),
        kind: "tool-result",
        toolUseId: id,
        replacement: MICRO_COMPACT_CLEARED_MESSAGE,
      });
    }
  }
}

export type ForkCompactOutcome =
  | "skipped"
  | "compacted"
  | "failed"
  | { kind: "quota_exhausted"; event: QuotaExhaustedEvent };

export async function maybeCompactFork(
  fork: Message[],
  ctx: RequestContext,
  lastUsage: UsageSnapshot | null,
  declarations: ProviderToolDeclaration[],
  options?: CompactForkOptions,
): Promise<ForkCompactOutcome> {
  const model = findModel({ provider: ctx.provider, model: ctx.model });
  if (!model) return "skipped";
  const window = resolveCompactWindow(model);
  const maxOutputTokens = providerCompactOutputLimit({ provider: ctx.provider, model: ctx.model });
  const autoThreshold = modelAutoCompactTrigger({
    model,
    window,
    maxOutputTokens,
    provider: ctx.provider,
  });
  const blockingLimit = modelBlockingCeiling({ model, window, maxOutputTokens });
  const threshold = Math.min(autoThreshold, blockingLimit);
  const used = computeUsedContextTokens(fork, lastUsage, ctx.provider, ctx.model);
  if (used < threshold) return "skipped";
  return compactFork(fork, ctx, declarations, options);
}

/** Replaces the fork transcript with a summary of it, keeping the system message. */
export async function compactFork(
  fork: Message[],
  ctx: RequestContext,
  declarations: ProviderToolDeclaration[] = [],
  options?: CompactForkOptions,
): Promise<Exclude<ForkCompactOutcome, "skipped">> {
  const captured: { quotaEvent?: QuotaExhaustedEvent } = {};
  const harness =
    options?.harness !== undefined
      ? options.harness
      : fork[0]?.role === "system"
        ? null
        : undefined;
  try {
    const result = await summarizeConversation(
      ctx,
      fork,
      declarations,
      undefined,
      (ev) => {
        if (ev.kind === "quota_exhausted") captured.quotaEvent = ev;
      },
      harness,
    );
    if (result.usage && (result.usage.inputTokens > 0 || result.usage.outputTokens > 0)) {
      options?.onCompactUsage?.(result.usage);
    }
    const formatted = renderCompactSummary(result.summary);
    if (!formatted || formatted === "Summary:" || formatted.length < 50) {
      return "failed";
    }
    const includedVoiceCallTalk = summarizesVoiceCallTalk(fork);
    const preservedImages = collectImageBlocks(fork).slice(-POST_COMPACT_MAX_IMAGES);
    // Never fall back to MAIN_SCOPE: a subagent without its own scope skips
    // live read/task rehydration rather than leaking main-session state.
    const forkScope = options?.forkId ?? ctx.agentOwnerId ?? null;
    const {
      blocks: rehydrationBlocks,
      liveTexts,
      restoredFiles,
    } = buildPostCompactRehydration(preservedImages, {
      readScope: forkScope,
      taskOwnerId: forkScope,
      cwd: ctx.cwd,
    });
    const loadedTools = forkScope === null ? [] : activeDeferredToolNames(forkScope);
    const summaryMessage = compactSummaryUserMessage(result.summary, {
      suppressFollowUpQuestions: true,
      includedVoiceCallTalk,
    });
    const sys = fork[0]?.role === "system" ? fork[0] : null;
    const content: ContentBlock[] = [{ type: "text", text: summaryMessage }, ...rehydrationBlocks];
    if (options?.needsStructuredOutput === true) {
      content.push({ type: "text", text: STRUCTURED_OUTPUT_FORCING_INSTRUCTION });
    }
    fork.length = 0;
    if (sys) fork.push(sys);
    fork.push({ role: "user", content });
    if (forkScope !== null) {
      readSetClearExcept(
        forkScope,
        restoredFiles.map((file) => file.path),
      );
    }
    if (ctx.toolOutputArchive) {
      // Mutate in place because callers pass a shallow-cloned streamCtx whose
      // toolOutputArchive references the loop's shared archive object.
      const pruned = restoreToolOutputArchive(fork, [], ctx.toolOutputArchive.notices);
      ctx.toolOutputArchive.observedCallIds = pruned.observedCallIds;
      ctx.toolOutputArchive.notices = pruned.notices;
    }
    options?.appendSidechainRecord?.({
      type: "compaction_mark",
      ts: nowIso(),
      uuid: crypto.randomUUID(),
      summary_ref: result.summary,
      provider: ctx.provider,
      model: ctx.model,
      version: 1,
      preTokens: result.preTokens,
      trigger: "auto",
      ...(preservedImages.length > 0 ? { preservedImages } : {}),
      ...(includedVoiceCallTalk ? { includedVoiceCallTalk: true as const } : {}),
      continuationTexts: [summaryMessage, ...liveTexts],
      ...(loadedTools.length > 0 ? { loadedTools } : {}),
    });
    providers.get(ctx.provider).onCompactionSucceeded?.(ctx);
    return "compacted";
  } catch (err) {
    if (
      ctx.abortSignal?.aborted ||
      isAbortError(err) ||
      (err instanceof Error && err.message === "aborted")
    ) {
      throw new AbortError();
    }
    if (err instanceof QuotaExhaustedError || captured.quotaEvent !== undefined) {
      const event: QuotaExhaustedEvent =
        captured.quotaEvent ??
        (err instanceof QuotaExhaustedError
          ? {
              kind: "quota_exhausted",
              provider: err.provider,
              model: err.model,
              resetEpochMs: err.resetEpochMs,
              message: err.message,
            }
          : (() => {
              throw err;
            })());
      return { kind: "quota_exhausted", event };
    }
    return "failed";
  }
}
