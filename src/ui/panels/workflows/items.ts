import type { WorkflowSnapshot } from "@/engine/background/workflows/runtime/history/snapshot.ts";
import type { WorkflowPhaseSpec } from "@/engine/background/workflows/runtime/parser/types.ts";
import {
  buildMergedPhases,
  type MergedPhase,
} from "@/engine/background/workflows/runtime/progress/merge.ts";
import {
  tallyWorkflowProgress,
  workflowCountText,
} from "@/engine/background/workflows/runtime/store/progress.ts";
import type {
  WorkflowAgentStatus,
  WorkflowProgressItem,
  WorkflowTaskLifecycle,
  WorkflowTaskStatus,
} from "@/engine/background/workflows/runtime/store/types.ts";
import { formatDuration, formatTokens } from "@/kernel/std/text/format.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import { wrapText } from "@/terminal-runtime/text/plain-wrap.ts";
import { type AgentDisplayStatus, CROSS, PAUSE_GLYPH, TICK } from "@/ui/chrome/progress/glyphs.ts";
import { displayRouteModelName } from "@/ui/transcript/tool-render/args.ts";

/**
 * One workflow as the panel shows it, whether it is still running in this session or
 * was read back from disk. Both sources collapse to this shape so every view below
 * reads one record and never asks where it came from.
 */
export interface WorkflowListItem {
  id: string;
  runId: string;
  name: string;
  description: string;
  status: WorkflowTaskStatus;
  agentCount: number;
  totalTokens: number;
  durationMs: number;
  startTime: number;
  script: string;
  scriptPath?: string;
  args?: unknown;
  phases: WorkflowPhaseSpec[];
  workflowProgress: WorkflowProgressItem[];
  live: boolean;
  historicalSuccesses?: number;
}

export interface WorkflowsPanelProps {
  sessionId?: string;
  cwd?: string;
  /** Open directly on this workflow; leaving it closes the panel. */
  initialDetailItemId?: string;
}
export function readWorkflowsPanelProps(props: unknown): WorkflowsPanelProps {
  if (!props || typeof props !== "object") return {};
  const out: WorkflowsPanelProps = {};
  if ("sessionId" in props && typeof props.sessionId === "string") out.sessionId = props.sessionId;
  if ("cwd" in props && typeof props.cwd === "string") out.cwd = props.cwd;
  if ("initialDetailItemId" in props && typeof props.initialDetailItemId === "string")
    out.initialDetailItemId = props.initialDetailItemId;
  return out;
}

export const NAME_MAX_CHARS = 50;
export const META_SEPARATOR = " · ";
/** A running agent only earns an idle badge once the silence is long enough to mean something. */
export const IDLE_BADGE_MIN_SECONDS = 30;
export const PROMPT_PREVIEW_MAX_LINES = 2;
const SPINNER_GLYPH = "⟳";
/** Width the expandable-prompt test wraps at, independent of the rendered column. */
const PROMPT_EXPANDABLE_PROBE_WIDTH = 40;

/** Live runs win over their own disk snapshot; newest first. */
export function mergeItems(
  liveTasks: WorkflowTaskLifecycle[],
  history: WorkflowSnapshot[],
): WorkflowListItem[] {
  const liveRunIds = new Set(liveTasks.map((task) => task.workflowRunId));
  const items: WorkflowListItem[] = liveTasks.map(liveItem);
  for (const snapshot of history) {
    if (liveRunIds.has(snapshot.workflowRunId ?? snapshot.runId)) continue;
    items.push(snapshotItem(snapshot));
  }
  return items.sort((left, right) => right.startTime - left.startTime);
}

export function liveItem(task: WorkflowTaskLifecycle): WorkflowListItem {
  return {
    id: task.id,
    runId: task.workflowRunId,
    name: task.title ?? task.workflowName,
    description: task.description,
    status: task.status,
    agentCount: task.agentCount,
    totalTokens: task.totalTokens,
    durationMs: (task.endedAt ?? Date.now()) - task.startedAt,
    startTime: task.startedAt,
    script: task.script ?? "",
    ...(task.scriptPath !== undefined ? { scriptPath: task.scriptPath } : {}),
    args: task.args,
    phases: task.phases ?? [],
    workflowProgress: task.workflowProgress,
    live: true,
    ...(task.historicalSuccesses !== undefined
      ? { historicalSuccesses: task.historicalSuccesses }
      : {}),
  };
}

export function snapshotItem(snapshot: WorkflowSnapshot): WorkflowListItem {
  return {
    id: snapshot.taskId,
    runId: snapshot.workflowRunId ?? snapshot.runId,
    name: snapshot.title ?? snapshot.workflowName ?? snapshot.summary ?? snapshot.runId,
    description: snapshot.summary ?? "",
    status:
      snapshot.status === "running" && snapshot.leaseLive !== true
        ? "interrupted"
        : snapshot.status,
    agentCount: snapshot.agentCount,
    totalTokens: snapshot.totalTokens,
    durationMs: snapshot.durationMs,
    startTime: snapshot.startTime,
    script: snapshot.script,
    ...(snapshot.scriptPath !== undefined ? { scriptPath: snapshot.scriptPath } : {}),
    args: snapshot.args,
    phases: snapshot.phases ?? [],
    workflowProgress: snapshot.workflowProgress,
    live: false,
    ...(snapshot.historicalSuccesses !== undefined
      ? { historicalSuccesses: snapshot.historicalSuccesses }
      : {}),
  };
}

/** How a resumed run splits its agents: kept from earlier attempts, replayed, and run now. */
export interface WorkflowRecoveryCounts {
  preserved: number;
  reused: number;
  current: number;
}

export function workflowRecoveryCounts(item: WorkflowListItem): WorkflowRecoveryCounts | undefined {
  const preserved = item.historicalSuccesses ?? 0;
  if (preserved <= 0) return undefined;
  const agents = item.workflowProgress.filter((entry) => entry.type === "workflow_agent");
  const reused = agents.filter((entry) => entry.cached).length;
  const current = agents.filter((entry) => !entry.historical && !entry.cached).length;
  return { preserved, reused, current };
}

export function workflowRecoverySummary(item: WorkflowListItem): string | undefined {
  const counts = workflowRecoveryCounts(item);
  if (counts === undefined) return undefined;
  return `${counts.preserved} preserved · ${counts.reused} reused · ${counts.current} current attempt`;
}

export function recoverableWorkflowAgents(item: WorkflowListItem): WorkflowAgentStatus[] {
  return item.workflowProgress
    .filter(
      (entry): entry is WorkflowAgentStatus =>
        entry.type === "workflow_agent" &&
        entry.state === "error" &&
        !entry.skipped &&
        !entry.stopped &&
        !!entry.taskId,
    )
    .sort((left, right) => left.index - right.index);
}

export function canResumeWorkflow(item: WorkflowListItem): boolean {
  if (!item.scriptPath) return false;
  return (
    item.status === "paused" ||
    item.status === "failed" ||
    item.status === "killed" ||
    item.status === "interrupted"
  );
}

export function mergedPhases(item: WorkflowListItem): MergedPhase[] {
  return buildMergedPhases({
    workflowProgress: item.workflowProgress,
    phases: item.phases,
  });
}

export function subtitleText(items: WorkflowListItem[]): string {
  const runningCount = items.filter((item) => item.status === "running").length;
  const completedCount = items.length - runningCount;
  const parts: string[] = [];
  if (runningCount > 0) parts.push(`${runningCount} running`);
  if (completedCount > 0) parts.push(`${completedCount} completed`);
  return parts.join(META_SEPARATOR);
}

export function statusGlyph(status: WorkflowTaskStatus): string {
  if (status === "completed") return TICK;
  if (status === "failed" || status === "killed") return CROSS;
  if (status === "paused" || status === "interrupted") return PAUSE_GLYPH;
  return SPINNER_GLYPH;
}

export function phaseGlyph(status: MergedPhase["status"], index: number): string {
  if (status === "done") return TICK;
  if (status === "failed") return CROSS;
  return String(index + 1);
}

export function rowMeta(item: WorkflowListItem): string {
  const parts: string[] = [];
  const progress = tallyWorkflowProgress(item.workflowProgress, item.agentCount);
  if (progress.skippedCount > 0)
    parts.push(workflowCountText(progress.done, progress.total, progress.skippedCount));
  else if (item.agentCount > 0)
    parts.push(`${item.agentCount} agent${item.agentCount === 1 ? "" : "s"}`);
  if (item.totalTokens > 0) parts.push(`${formatTokens(item.totalTokens)} tok`);
  parts.push(formatDuration(item.durationMs));
  return parts.join(META_SEPARATOR);
}

export function truncateName(name: string): string {
  if (name.length <= NAME_MAX_CHARS) return name;
  return `${name.slice(0, NAME_MAX_CHARS - 1)}…`;
}

/** An agent whose workflow has stopped reads as interrupted, whatever it was doing. */
export function agentStatusLabel(input: {
  agent: WorkflowAgentStatus;
  workflowActive: boolean;
}): AgentDisplayStatus {
  const { agent, workflowActive } = input;
  if (agent.skipped) return "skipped";
  if (agent.state === "done") return "done";
  if (agent.state === "error" && agent.stopped) return "interrupted";
  if (agent.state === "error") return "failed";
  if (!workflowActive) return "interrupted";
  // No start time means no slot was ever granted: the agent is waiting, not working.
  return agent.startedAt === undefined ? "queued" : "running";
}

/** Seconds a running agent has gone without progress; null when that is not the question. */
export function agentIdleSeconds(
  agent: WorkflowAgentStatus,
  status: AgentDisplayStatus,
  now: number,
): number | null {
  if (status !== "running") return null;
  const seconds = Math.floor((now - agent.lastProgressAt) / 1000);
  return seconds >= IDLE_BADGE_MIN_SECONDS ? seconds : null;
}

export function agentModelName(agent: WorkflowAgentStatus): string | undefined {
  return agent.route ? displayRouteModelName(agent.route) : agent.model;
}

export function agentRowMeta(
  agent: WorkflowAgentStatus,
  status: AgentDisplayStatus,
  now: number = Date.now(),
): string {
  const parts: string[] = [];
  if (status === "skipped") parts.push("skipped");
  const model = agentModelName(agent);
  if (model) parts.push(model);
  if (agent.tokens != null) parts.push(`${formatTokens(agent.tokens)} tok`);
  if (agent.toolCalls != null && agent.toolCalls > 0) {
    parts.push(`${agent.toolCalls} ${pluralize(agent.toolCalls, "tool")}`);
  }
  const idleSeconds = agentIdleSeconds(agent, status, now);
  if (idleSeconds !== null) parts.push(`idle ${formatDuration(idleSeconds * 1000)}`);
  if (status === "queued") {
    parts.push(
      agent.queuedAt === undefined
        ? "queued"
        : `waiting ${formatDuration(Math.max(0, now - agent.queuedAt))}`,
    );
  }
  if (status === "done" && agent.startedAt !== undefined) {
    parts.push(formatDuration(agent.lastProgressAt - agent.startedAt));
  }
  return parts.length > 0 ? `${META_SEPARATOR}${parts.join(META_SEPARATOR)}` : "";
}

export function isPromptExpandable(agent: WorkflowAgentStatus): boolean {
  const promptText = agent.transcript?.prompt ?? agent.promptPreview ?? "";
  if (promptText.length === 0) return false;
  return wrapText(promptText, PROMPT_EXPANDABLE_PROBE_WIDTH).length > PROMPT_PREVIEW_MAX_LINES;
}
