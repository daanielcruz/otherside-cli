import {
  appendRecord,
  goalEndedMarker,
  goalSetMarker,
  nowIso,
  type Session,
} from "@/engine/session/index.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import { formatGoalDuration } from "./runtime/goal-verdict.ts";
import {
  type ActiveGoal,
  clearActiveGoal,
  getActiveGoal,
  MAX_GOAL_CHARS,
  setActiveGoal,
} from "./state.ts";

export const BULLSEYE = "◎";

const CLEAR_KEYWORDS = new Set(["clear", "stop", "off", "reset", "none", "cancel"]);

export function isGoalClearKeyword(s: string): boolean {
  return CLEAR_KEYWORDS.has(s.trim().toLowerCase());
}

export interface GoalCommandResult {
  feedback: string;
  metaMessage?: string;
  event?:
    | { kind: "goal_set"; condition: string; setAt: number }
    | { kind: "goal_cleared"; condition: string };
}

function runGoal(sessionId: string, args: string): GoalCommandResult {
  const trimmed = args.trim();

  if (trimmed === "") {
    return { feedback: formatGoalStatus(getActiveGoal(sessionId)) };
  }

  if (isGoalClearKeyword(trimmed)) {
    const cleared = clearActiveGoal(sessionId);
    if (cleared === undefined) return { feedback: "No goal set" };
    return {
      feedback: `Goal cleared: ${cleared.condition}`,
      event: { kind: "goal_cleared", condition: cleared.condition },
    };
  }

  if (trimmed.length > MAX_GOAL_CHARS) {
    return {
      feedback: `Goal condition is limited to ${MAX_GOAL_CHARS} characters (got ${trimmed.length})`,
    };
  }

  const goal = setActiveGoal(sessionId, trimmed);
  return {
    feedback: `Goal set: ${trimmed}`,
    metaMessage: composeGoalMetaMessage(trimmed),
    event: { kind: "goal_set", condition: trimmed, setAt: goal.setAt },
  };
}

/** Runs `/goal <args>` for the session and writes the status change it made to the transcript. */
export async function recordGoalCommand(
  session: Session,
  args: string,
): Promise<GoalCommandResult> {
  const result = runGoal(session.id, args);
  if (result.event === undefined) return result;
  const { kind, condition } = result.event;
  await appendRecord(session, {
    type: "attachment",
    ts: nowIso(),
    attachment: kind === "goal_set" ? goalSetMarker(condition) : goalEndedMarker(condition),
  });
  return result;
}

export function formatGoalStatus(goal: ActiveGoal | undefined): string {
  if (goal === undefined) {
    return "No goal set. Usage: `/goal <condition>`";
  }
  const iterationsLabel =
    goal.iterations === 0
      ? "not yet evaluated"
      : `${goal.iterations} ${pluralize(goal.iterations, "turn")}`;
  const reasonSuffix = goal.lastReason ? `\nLast check: ${lastCheckSummary(goal.lastReason)}` : "";
  return `Goal active: ${goal.condition} (${iterationsLabel})${reasonSuffix}`;
}

/** A check's reason as a status line shows it: its first line. */
export function lastCheckSummary(reason: string): string {
  return reason.trim().split("\n", 1)[0] ?? "";
}

function composeGoalMetaMessage(condition: string): string {
  return `A session-scoped Stop hook is now active with condition: "${condition}". Briefly acknowledge the goal, then immediately start (or continue) working toward it — treat the condition itself as your directive and do not pause to ask the user what to do. The hook will block stopping until the condition holds. It auto-clears once the condition is met — do not tell the user to run \`/goal clear\` after success; that's only for clearing a goal early.`;
}

const SECOND_MS = 1_000;

/** The span is omitted for the first second, while it has nothing to say yet. */
export function formatGoalStatusBar(goal: ActiveGoal, now: number = Date.now()): string {
  const elapsedMs = Math.max(0, now - goal.setAt);
  const span = elapsedMs < SECOND_MS ? "" : ` (${formatGoalDuration(elapsedMs)})`;
  return `${BULLSEYE} /goal active${span}`;
}
