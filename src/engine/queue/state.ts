import { withdrawMetaMessages } from "@/engine/queue/meta-messages.ts";
import { sessionOutputTokens } from "@/engine/session/usage/output-tokens.ts";

export const MAX_GOAL_CHARS = 4000;

/**
 * The command that sets a goal. A directive waits under the name of the command
 * that wrote it, so this is also what a goal's directive is withdrawn by.
 */
export const GOAL_COMMAND_NAME = "goal";

export interface ActiveGoal {
  condition: string;
  /** Verdicts the goal's checks reached; a check that failed, timed out or was cancelled is not one. */
  iterations: number;
  setAt: number;
  /** The session's output-token count when the goal started; its spend is measured from here. */
  tokensAtStart: number;
  lastReason?: string;
  /** The model paused the goal until the user's next message, saying why. */
  paused?: GoalPause;
  /** Present while background work holds the goal's check back. */
  deferral?: GoalDeferral;
  /** Check-ins sent while the session sat idle since the user last wrote. */
  idleCheckIns?: number;
  /** On a goal a resume brought back: when the transcript set it. Its counters started over at the resume. */
  resumedFrom?: number;
}

export interface GoalPause {
  reason: string;
  /** Whether the turn already showed the pause to the user. */
  shown: boolean;
}

export interface GoalDeferral {
  /** When the current wait began; a check-in starts the next wait. */
  since: number;
  /** Check-ins sent during this run of background work. */
  checkIns: number;
  /** The last time a turn ended with the check held back. */
  lastPassAt: number;
}

const goalsBySession = new Map<string, ActiveGoal>();

export function getActiveGoal(sessionId: string): ActiveGoal | undefined {
  return goalsBySession.get(sessionId);
}

/** A new goal replaces the session's goal, and any directive the replaced one still had waiting. */
export function setActiveGoal(sessionId: string, condition: string): ActiveGoal {
  withdrawMetaMessages(sessionId, GOAL_COMMAND_NAME);
  const goal: ActiveGoal = {
    condition,
    iterations: 0,
    setAt: Date.now(),
    tokensAtStart: sessionOutputTokens(sessionId),
  };
  goalsBySession.set(sessionId, goal);
  return goal;
}

/**
 * Ends the session's goal however it ends: met, failed, cleared or retired. A
 * directive still waiting for its request announces a goal that no longer
 * stands, so it goes too, even when the goal itself had already ended.
 */
export function clearActiveGoal(sessionId: string): ActiveGoal | undefined {
  withdrawMetaMessages(sessionId, GOAL_COMMAND_NAME);
  const goal = goalsBySession.get(sessionId);
  if (goal === undefined) return undefined;
  goalsBySession.delete(sessionId);
  return goal;
}

/** A check found the goal unmet: one more verdict, and its reason is the latest. */
export function recordUnmetVerdict(sessionId: string, reason: string | undefined): void {
  const goal = goalsBySession.get(sessionId);
  if (goal === undefined) return;
  goal.iterations += 1;
  if (reason === undefined) delete goal.lastReason;
  else goal.lastReason = reason;
}

/** The goal stays; until the user writes, an unmet check no longer sends the model back. */
export function pauseActiveGoal(sessionId: string, reason: string): void {
  const goal = goalsBySession.get(sessionId);
  if (goal !== undefined) goal.paused = { reason, shown: false };
}

/** The user wrote: a paused goal holds the model to its condition again. */
export function resumePausedGoal(sessionId: string): void {
  delete goalsBySession.get(sessionId)?.paused;
}

/** The reason of a pause the user has not been shown yet, marking it shown. */
export function takeUnshownGoalPause(sessionId: string): string | undefined {
  const pause = goalsBySession.get(sessionId)?.paused;
  if (pause === undefined || pause.shown) return undefined;
  pause.shown = true;
  return pause.reason;
}

export function setGoalDeferral(sessionId: string, deferral: GoalDeferral | undefined): void {
  const goal = goalsBySession.get(sessionId);
  if (goal === undefined) return;
  if (deferral === undefined) delete goal.deferral;
  else goal.deferral = deferral;
}

export function setGoalIdleCheckIns(sessionId: string, count: number | undefined): void {
  const goal = goalsBySession.get(sessionId);
  if (goal === undefined) return;
  if (count === undefined) delete goal.idleCheckIns;
  else goal.idleCheckIns = count;
}

/** When the goal standing as a session's turn began was set; none when no goal stood. */
const goalSetAtTurnStart = new Map<string, number>();

export function noteGoalAtTurnStart(sessionId: string): void {
  const goal = goalsBySession.get(sessionId);
  if (goal === undefined) goalSetAtTurnStart.delete(sessionId);
  else goalSetAtTurnStart.set(sessionId, goal.setAt);
}

/** A goal set during the running turn that no check has judged yet. */
export function goalSetThisTurnUnchecked(sessionId: string, goal: ActiveGoal): boolean {
  return goal.iterations === 0 && goal.setAt !== goalSetAtTurnStart.get(sessionId);
}

export function _resetGoalsForTesting(): void {
  goalsBySession.clear();
  goalSetAtTurnStart.clear();
}

/** The part of a transcript record a goal is rebuilt from. */
export interface GoalStateRecord {
  type: string;
  kind?: string;
  payload?: unknown;
  ts?: string;
  isSidechain?: boolean;
  attachment?: unknown;
}

interface GoalEventRecord extends GoalStateRecord {
  type: "hook_event";
  ts: string;
  kind: string;
  payload: unknown;
}

/**
 * Rebuilds the session's goal from its transcript, counters included, as a
 * rewind leaves it. A goal a resume brought back stays as it is while the
 * transcript still sets it: the counters it started over keep counting.
 */
export function restoreGoalFromRecords(
  sessionId: string,
  records: ReadonlyArray<GoalStateRecord>,
  hookEvents: ReadonlyArray<GoalStateRecord> = [],
): ActiveGoal | undefined {
  const recorded = goalFromRecords(records, hookEvents);
  const live = goalsBySession.get(sessionId);
  if (recorded === undefined) return adoptGoal(sessionId, undefined);
  if (live !== undefined && isResumedFrom(live, recorded)) return live;
  // The goal the rewind keeps is the live one when the condition matches: its spend runs on.
  const tokensAtStart =
    live?.condition === recorded.condition ? live.tokensAtStart : sessionOutputTokens(sessionId);
  return adoptGoal(sessionId, { ...recorded, tokensAtStart });
}

/** A resumed session's goal comes back with fresh counters: no verdicts yet, set now. */
export function resumeGoalFromRecords(
  sessionId: string,
  records: ReadonlyArray<GoalStateRecord>,
  hookEvents: ReadonlyArray<GoalStateRecord> = [],
): ActiveGoal | undefined {
  const recorded = goalFromRecords(records, hookEvents);
  if (recorded === undefined) return adoptGoal(sessionId, undefined);
  return adoptGoal(sessionId, {
    condition: recorded.condition,
    iterations: 0,
    setAt: Date.now(),
    tokensAtStart: sessionOutputTokens(sessionId),
    resumedFrom: recorded.setAt,
  });
}

function adoptGoal(sessionId: string, goal: ActiveGoal | undefined): ActiveGoal | undefined {
  if (goal === undefined) goalsBySession.delete(sessionId);
  else goalsBySession.set(sessionId, goal);
  return goal;
}

/** A goal as the transcript records it; how much the session had spent when it started is not recorded. */
type RecordedGoal = Omit<ActiveGoal, "tokensAtStart">;

function isResumedFrom(live: ActiveGoal, recorded: RecordedGoal): boolean {
  return live.resumedFrom === recorded.setAt && live.condition === recorded.condition;
}

function goalFromRecords(
  records: ReadonlyArray<GoalStateRecord>,
  hookEvents: ReadonlyArray<GoalStateRecord>,
): RecordedGoal | undefined {
  let active: RecordedGoal | undefined;
  for (const record of goalStateRecords(records, hookEvents)) {
    if (record.isSidechain === true) continue;
    if (record.type === "hook_event") {
      active = goalFromHookEvent(record, active);
      continue;
    }
    if (record.type === "attachment") {
      active = goalFromAttachment(record, active);
    }
  }
  return active;
}

function goalStateRecords(
  records: ReadonlyArray<GoalStateRecord>,
  hookEvents: ReadonlyArray<GoalStateRecord>,
): GoalStateRecord[] {
  return [...records, ...hookEvents].filter(
    (record) => record.type === "hook_event" || record.type === "attachment",
  );
}

function goalFromHookEvent(
  record: GoalStateRecord,
  active: RecordedGoal | undefined,
): RecordedGoal | undefined {
  const payload = objectPayload(record.payload);
  const condition = typeof payload?.condition === "string" ? payload.condition : null;
  if (record.kind === "goal_set" && condition !== null) {
    return {
      condition,
      iterations: 0,
      setAt: timestampFrom(payload?.setAt, record.ts),
    };
  }
  if (record.kind === "goal_cleared" || record.kind === "goal_met") return undefined;
  if (record.kind !== "goal_not_met" || active === undefined) return active;

  active.iterations = Math.max(
    active.iterations,
    restoredIteration(payload?.iteration, active.iterations + 1),
  );
  if (typeof payload?.reason === "string") active.lastReason = payload.reason;
  return active;
}

function goalFromAttachment(
  record: GoalStateRecord,
  active: RecordedGoal | undefined,
): RecordedGoal | undefined {
  const attachment = objectPayload(record.attachment);
  if (attachment?.type !== "goal_status") return active;
  if (attachment.met === true || attachment.cleared === true || attachment.failed === true) {
    return undefined;
  }
  if (typeof attachment.condition !== "string") return undefined;

  const reason = typeof attachment.reason === "string" ? attachment.reason : undefined;
  const isSetMarker = reason === undefined && attachment.iteration === undefined;
  const next =
    active?.condition === attachment.condition && !isSetMarker
      ? active
      : {
          condition: attachment.condition,
          iterations: 0,
          setAt: timestampFrom(undefined, record.ts),
        };
  const fallbackIteration = reason === undefined ? next.iterations : next.iterations + 1;
  next.iterations = Math.max(
    next.iterations,
    restoredIteration(attachment.iteration, fallbackIteration),
  );
  if (reason !== undefined) next.lastReason = reason;
  return next;
}

function objectPayload(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function timestampFrom(value: unknown, fallback: string | undefined): number {
  const timestamp = typeof value === "number" ? value : Date.parse(fallback ?? "");
  return Number.isFinite(timestamp) ? timestamp : Date.now();
}

function restoredIteration(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

export function _isGoalEventRecord(r: unknown): r is GoalEventRecord {
  if (!r || typeof r !== "object") return false;
  const rec = r as Record<string, unknown>;
  return rec.type === "hook_event" && typeof rec.kind === "string" && rec.kind.startsWith("goal_");
}
