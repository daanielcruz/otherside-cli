import { estimateHarnessTokens } from "@/engine/session/compact/harness-baseline.ts";
import { estimateConversationTokens } from "@/engine/session/compact/token-count.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { latestContextUsageSnapshotFromSessionRecords } from "@/engine/session/state.ts";
import { deriveChipUsage } from "@/engine/session/usage/chip-derive.ts";
import { emptyTokenTotals, positiveTokenDelta } from "@/engine/session/usage/provider.ts";
import {
  type ContextUsageSnapshot,
  mergeContextUsageSnapshot,
} from "@/engine/session/usage/snapshot.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

/** The main thread's context estimated from its conversation and the harness, as after a compaction. */
export function estimatedMainContext(
  messages: readonly Message[],
  route: ProviderModelRoute,
): ContextUsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens:
      estimateConversationTokens(messages) + estimateHarnessTokens(route.provider, route.model),
    cacheCreationInputTokens: 0,
  };
}

/** The main thread's last request stamped in the session's transcript on `route`, or null. */
export function stampedMainContext(
  session: Pick<Session, "records" | "usageRecords">,
  route: ProviderModelRoute,
): ContextUsageSnapshot | null {
  const stamped = latestContextUsageSnapshotFromSessionRecords(
    session.records,
    route,
    session.usageRecords,
  );
  if (!stamped) return null;
  return {
    inputTokens: stamped.inputTokens,
    outputTokens: stamped.outputTokens,
    cacheReadInputTokens: stamped.cacheReadInputTokens,
    cacheCreationInputTokens: stamped.cacheCreationInputTokens,
    ...(stamped.contextTokens !== undefined ? { contextTokens: stamped.contextTokens } : {}),
  };
}

/**
 * A main-thread request's usage so far after one more report from its provider.
 * `context` is the reading it moves to: a report that grows the prompt side moves it,
 * output alone does not unless the request carries an explicit context count.
 */
export function reportedMainContext(
  request: ContextUsageSnapshot,
  report: Partial<ContextUsageSnapshot>,
): { request: ContextUsageSnapshot; context: ContextUsageSnapshot | null } {
  const next = mergeContextUsageSnapshot(request, report);
  const grown = positiveTokenDelta({ ...request, thoughtTokens: 0 }, { ...next, thoughtTokens: 0 });
  const moved =
    next.contextTokens !== undefined ||
    grown.inputTokens + grown.cacheReadInputTokens + grown.cacheCreationInputTokens > 0;
  return { request: next, context: moved ? next : null };
}

/** The tokens the terminal's context chip shows for the main thread's `context`. */
export function mainContextTokens(
  context: ContextUsageSnapshot,
  conversation: ProviderModelRoute & { messages: readonly Message[] },
): number {
  return deriveChipUsage({
    mainLastContext: context,
    messages: conversation.messages,
    mainTokenTotals: emptyTokenTotals(),
    provider: conversation.provider,
    model: conversation.model,
    contextWarningSuppressed: true,
    fallbackContextTokens: estimateConversationTokens(conversation.messages),
    queuedText: "",
    autoCompactRemainingPct: () => undefined,
  }).activeContextTotal;
}
