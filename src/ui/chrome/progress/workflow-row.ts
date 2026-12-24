import {
  buildMergedPhases,
  type MergedPhase,
} from "@/engine/background/workflows/runtime/progress/merge.ts";
import {
  tallyWorkflowProgress,
  workflowCountText,
} from "@/engine/background/workflows/runtime/store/progress.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { formatDuration, formatTokens } from "@/kernel/std/text/format.ts";

import { Color, type ColorValue } from "@/ui/theme/theme.ts";

export interface WorkflowRowParts {
  name: string;
  description: string;
  statusText: string;
  bulletColor: ColorValue | undefined;
  stateVerb: string | undefined;
  stateColor: ColorValue | undefined;
}

export function isFinalWorkflowStatus(status: string): boolean {
  return status === "completed" || status === "failed" || status === "killed";
}

function workflowBulletColor(status: string, failedCount: number): ColorValue | undefined {
  if (isFinalWorkflowStatus(status)) {
    return status === "completed" ? Color.success : Color.error;
  }
  if (failedCount > 0) return Color.error;
  if (status === "paused") return Color.warning;
  return undefined;
}

function getCurrentPhaseTitle(task: WorkflowTaskLifecycle): string {
  return currentPhaseTitle(
    buildMergedPhases({
      workflowProgress: task.workflowProgress,
      ...(task.phases !== undefined ? { phases: task.phases } : {}),
    }),
  );
}

/** The phase a run is in: the one still running, else the last finished, else the first. */
export function currentPhaseTitle(phases: readonly MergedPhase[]): string {
  if (phases.length === 0) return "";
  const running = phases.find((p) => p.status === "running");
  if (running) return running.title;
  const done = [...phases].reverse().find((p) => p.status === "done");
  if (done) return done.title;
  return phases[0]?.title ?? "";
}

function summarizeDescription(rawDescription: string, name: string): string {
  const head = rawDescription.includes(":")
    ? rawDescription.slice(0, rawDescription.indexOf(":"))
    : rawDescription;
  const trimmed = head.trim();
  return trimmed === name ? "" : trimmed;
}

export function buildWorkflowRowParts(task: WorkflowTaskLifecycle, now: number): WorkflowRowParts {
  const progress = tallyWorkflowProgress(task.workflowProgress, task.agentCount);
  const endRef = isFinalWorkflowStatus(task.status) ? (task.endedAt ?? task.startedAt) : now;
  const elapsedMs = Math.max(0, endRef - task.startedAt);

  const phase = getCurrentPhaseTitle(task);
  const agentsText =
    progress.total > 0
      ? workflowCountText(progress.done, progress.total, progress.skippedCount) +
        (progress.skippedCount ? "" : " agents")
      : "";
  const failedText = progress.failedCount > 0 ? `${progress.failedCount} failed` : "";
  const elapsed = formatDuration(elapsedMs);
  const tokenText = task.totalTokens > 0 ? `↓ ${formatTokens(task.totalTokens)} tokens` : "";

  const parts = [phase, agentsText, failedText, elapsed, tokenText].filter(Boolean);

  return {
    name: task.workflowName,
    description: summarizeDescription(task.description, task.workflowName),
    statusText: parts.join(" · "),
    bulletColor: workflowBulletColor(task.status, progress.failedCount),
    stateVerb: undefined,
    stateColor: undefined,
  };
}
