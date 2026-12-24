import {
  type AttachmentRecord,
  appendRecord,
  type GoalStatusAttachment,
  nowIso,
  type Session,
} from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { formatTokens } from "@/kernel/std/text/format.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { GoalVerdict, GoalVerdictOutcome } from "@/kernel/std/types/goal-verdict.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const HEADLINES: Record<GoalVerdictOutcome, string> = {
  not_met: "Goal not yet met… continuing",
  met: "Goal achieved",
  failed: "Goal could not be achieved",
};

/** Records what a goal check concluded, for the transcript now and after resume. */
export async function recordGoalVerdict(
  session: Session,
  verdict: GoalVerdict,
): Promise<AgentEvent> {
  const record: AttachmentRecord = {
    type: "attachment",
    ts: nowIso(),
    attachment: goalVerdictAttachment(verdict),
  };
  await appendRecord(session, record).catch(() => {});
  return { kind: "goal_verdict", ...verdict };
}

function goalVerdictAttachment(verdict: GoalVerdict): GoalStatusAttachment {
  const { outcome, condition, ...details } = verdict;
  return {
    type: "goal_status",
    condition,
    met: outcome === "met",
    ...(outcome === "failed" ? { failed: true } : {}),
    ...details,
  };
}

/** The verdict a goal status attachment carries; a marker carries none. */
export function readGoalVerdict(attachment: unknown): GoalVerdict | null {
  if (!isRecord(attachment) || attachment.type !== "goal_status") return null;
  if (attachment.sentinel === true || typeof attachment.condition !== "string") return null;
  return {
    outcome: verdictOutcome(attachment),
    condition: attachment.condition,
    iteration: typeof attachment.iteration === "number" ? attachment.iteration : 0,
    ...(typeof attachment.reason === "string" ? { reason: attachment.reason } : {}),
    ...(typeof attachment.durationMs === "number" ? { durationMs: attachment.durationMs } : {}),
    ...(typeof attachment.tokens === "number" ? { tokens: attachment.tokens } : {}),
  };
}

function verdictOutcome(attachment: Record<string, unknown>): GoalVerdictOutcome {
  if (attachment.failed === true) return "failed";
  return attachment.met === true ? "met" : "not_met";
}

/** The transcript row a verdict paints. */
export function goalVerdictEntry(id: string, verdict: GoalVerdict): TranscriptEntry {
  return { id, kind: "goal_status", text: goalVerdictHeadline(verdict), goalVerdict: verdict };
}

export function goalVerdictHeadline(verdict: GoalVerdict): string {
  return HEADLINES[verdict.outcome];
}

/** `0s · 1 turn · 26 tokens` — what a goal that ended spent; nothing while it runs. */
export function goalVerdictStats(verdict: GoalVerdict): string | null {
  if (verdict.outcome === "not_met") return null;
  const stats: string[] = [];
  if (verdict.durationMs !== undefined) stats.push(formatGoalDuration(verdict.durationMs));
  stats.push(`${verdict.iteration} ${pluralize(verdict.iteration, "turn")}`);
  if (verdict.tokens !== undefined) stats.push(`${formatTokens(verdict.tokens)} tokens`);
  return stats.join(" · ");
}

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The coarsest unit that fits the span, so a readout stays one short token. */
export function formatGoalDuration(elapsedMs: number): string {
  if (elapsedMs >= DAY_MS) return `${Math.floor(elapsedMs / DAY_MS)}d`;
  if (elapsedMs >= HOUR_MS) return `${Math.floor(elapsedMs / HOUR_MS)}h`;
  if (elapsedMs >= MINUTE_MS) return `${Math.floor(elapsedMs / MINUTE_MS)}m`;
  return `${Math.floor(Math.max(0, elapsedMs) / SECOND_MS)}s`;
}
