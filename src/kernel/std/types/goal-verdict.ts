export const GOAL_VERDICT_OUTCOMES = ["not_met", "met", "failed"] as const;

export type GoalVerdictOutcome = (typeof GOAL_VERDICT_OUTCOMES)[number];

/**
 * What one goal check concluded, as the transcript reports it. A verdict that
 * ends the goal (met or failed) also says what the goal spent getting there.
 */
export interface GoalVerdict {
  outcome: GoalVerdictOutcome;
  condition: string;
  /** Verdicts the goal reached, this one included. */
  iteration: number;
  reason?: string;
  durationMs?: number;
  /** Output tokens the session spent since the goal was set. */
  tokens?: number;
}
