import { diagnosticPath, isStreamEnabled, writeDiagnostic } from "@/devtools/diagnostics.ts";
import type { ProviderErrorClass } from "@/engine/providers/_shared/provider-error.ts";
import type { ErrorClass, RequestFailure } from "@/kernel/std/types/error-meta.ts";

export const GOAL_CHECK_ERROR_CATEGORIES = [
  "timeout",
  "cancelled",
  "quota_exhausted",
  "context_overflow",
  "api_error",
  "invalid_verdict",
] as const;

export type GoalCheckErrorCategory = (typeof GOAL_CHECK_ERROR_CATEGORIES)[number];

export const GOAL_CHECK_DIAGNOSTIC_OUTCOMES = [
  "met",
  "not_met",
  "impossible",
  "timed_out",
  "cancelled",
  "failed",
] as const;

export type GoalCheckDiagnosticOutcome = (typeof GOAL_CHECK_DIAGNOSTIC_OUTCOMES)[number];

export interface GoalCheckDiagnosticRecord {
  readonly at: string;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly iteration: number;
  readonly provider: string;
  readonly model: string;
  readonly budgetAttempt: number;
  readonly initialBudgetTokens: number;
  readonly finalBudgetTokens: number;
  readonly sessionMessageCount: number;
  readonly estimatedSessionTokens: number;
  readonly inputMessageCount: number;
  readonly estimatedInputTokens: number;
  readonly outcome: GoalCheckDiagnosticOutcome;
  readonly errorCategory?: GoalCheckErrorCategory;
  readonly errorClass?: ErrorClass | ProviderErrorClass;
  readonly failure?: RequestFailure;
  readonly status?: number;
  /** What the provider's error body names; identifiers only, never its message. */
  readonly errorCode?: string;
  readonly errorType?: string;
  readonly errorParam?: string;
  /** This attempt failed and the check asked the session's own model next. */
  readonly retriedOnSessionModel?: true;
  readonly reason?: string;
}

export function recordGoalCheckDiagnostic(
  sessionId: string,
  record: GoalCheckDiagnosticRecord,
): void {
  if (!isStreamEnabled("goal-check")) return;
  writeDiagnostic(diagnosticPath({ stream: "goal-check", sessionId }), record);
}
