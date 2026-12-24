import {
  type BackgroundTask,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import { isSessionBackgroundWork } from "@/engine/background/tasks/session-work.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { findModel } from "@/engine/model/catalog.ts";
import {
  configuredCompactWindow,
  modelAutoCompactTrigger,
  providerCompactOutputLimit,
} from "@/engine/session/compact/index.ts";
import type { fireUserPromptSubmitHooks } from "@/kernel/hooks/handler.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

export function computeAutoCompactRemainingPct(
  usedTokens: number,
  modelId: string,
  providerId: ProviderId,
): number | undefined {
  const model = findModel({ provider: providerId, model: modelId });
  if (!model) return undefined;
  if (model.contextWindow <= 0) return undefined;
  const window = configuredCompactWindow(model.contextWindow).window;
  const threshold = modelAutoCompactTrigger({
    model,
    window,
    maxOutputTokens: providerCompactOutputLimit({ provider: providerId, model: modelId }),
    provider: providerId,
  });
  if (threshold <= 0) return undefined;
  if (usedTokens < threshold * 0.7) return undefined;
  if (usedTokens >= threshold) return 0;
  return Math.max(1, Math.round((1 - usedTokens / threshold) * 100));
}

/** Background work the status-row pill counts: shells and MCP tool calls; agents have their own strip. */
export function countsInStatusPill(task: BackgroundTask): boolean {
  return task.kind !== "agent";
}

export function bgPillLabelFor(tasks: BackgroundTask[]): string | undefined {
  const visible = tasks.filter(isSessionBackgroundWork);
  if (visible.length === 0) return undefined;
  const n = visible.length;
  const allAgents = visible.every((t) => t.kind === "agent");
  const allMonitors = visible.every((t) => t.monitor !== undefined);
  const allShells = visible.every((t) => t.kind === "shell" && t.monitor === undefined);
  const allMcpCalls = visible.every((t) => t.kind === "mcp");
  if (allAgents) return n === 1 ? "1 local agent" : `${n} local agents`;
  if (allMonitors) return n === 1 ? "1 monitor" : `${n} monitors`;
  if (allShells) return n === 1 ? "1 shell" : `${n} shells`;
  if (allMcpCalls) return n === 1 ? "1 MCP task" : `${n} MCP tasks`;
  return n === 1 ? "1 background task" : `${n} background tasks`;
}

/**
 * The pill's label for the background work running now, or undefined when none
 * runs. The status row and a turn's completion line both name the work by it, so
 * the two never disagree on what is still running.
 */
export function runningBackgroundLabel(): string | undefined {
  return bgPillLabelFor(listBackgroundTasks().filter(countsInStatusPill));
}

export function compactDoneText(info: {
  mode: "summary" | "failed";
  durationMs: number;
  truncatedMessages: number;
  error?: string;
  cancelled?: boolean;
}): string {
  const seconds = Math.max(0, Math.round(info.durationMs / 1000));
  if (info.mode === "failed") {
    // `cancelled` reflects the real abort signal and is the trustworthy source;
    // the regex is a fallback for callers/records that predate that field.
    const canceled =
      info.cancelled ??
      (info.error !== undefined && /user-cancel|aborted|cancell?ed/i.test(info.error));
    if (canceled) {
      return `Compaction canceled (${seconds}s)`;
    }
    return `Conversation compact failed (${seconds}s) — ${info.error ?? "summary fork failed"}`;
  }
  if (info.truncatedMessages > 0) {
    return `Conversation compacted (${seconds}s · truncated ${info.truncatedMessages} oldest message${info.truncatedMessages === 1 ? "" : "s"})`;
  }
  return `Conversation compacted (${seconds}s)`;
}

export function effortBadge({
  ultracode,
  effort,
  hasEffort,
}: {
  ultracode: boolean;
  effort: EffortLevel | null;
  hasEffort: boolean;
}): string | undefined {
  if (ultracode) return hasEffort && effort ? `ultracode ${effort}` : `ultracode`;
  if (hasEffort && effort) return effort;
  return undefined;
}

export function thinkingSuffixFor(provider: string, effort: EffortLevel | null): string {
  if (effort === null) return "";
  if (!getProviderConfig(provider as ProviderId)?.featureFlags?.thinkingSuffix) return "";
  return ` with ${effort} effort`;
}

export function formatHookOutcome(
  outcome: Awaited<ReturnType<typeof fireUserPromptSubmitHooks>>["outcomes"][number],
): string {
  if (outcome.kind === "non_zero_exit") return `exit ${outcome.code}`;
  if (outcome.kind === "spawn_failed") return outcome.error;
  if (outcome.kind === "prompt_blocked") return outcome.reason;
  return outcome.kind;
}
