import {
  type GoalCheckDiagnosticOutcome,
  type GoalCheckErrorCategory,
  recordGoalCheckDiagnostic,
} from "@/devtools/goal-check.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { shortTextRoute } from "@/engine/model/facts/cheapest-strongest.ts";
import { type EffortRoute, goalEvaluatorRoute } from "@/engine/model/facts/goal-evaluator.ts";
import { providerErrorNames } from "@/engine/providers/_shared/error-wire.ts";
import {
  type ProviderErrorClass,
  resolveProviderError,
} from "@/engine/providers/_shared/provider-error.ts";
import { QuotaExhaustedError } from "@/engine/providers/_shared/retry.ts";
import * as providers from "@/engine/providers/registry.ts";
import { clearActiveGoal, getActiveGoal, recordUnmetVerdict } from "@/engine/queue/state.ts";
import { estimateConversationTokens } from "@/engine/session/compact/token-count.ts";
import { nowIso, type Session } from "@/engine/session/index.ts";
import { joinMetaMessages, modelOnlyMessageRecord } from "@/engine/session/meta-message.ts";
import {
  addSessionOutputTokens,
  sessionOutputTokens,
} from "@/engine/session/usage/output-tokens.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { isContextWindowExceeded } from "@/engine/transport/_infra/classify/classify.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import {
  type ErrorClass,
  type ErrorMeta,
  type ProviderErrorNames,
  ProviderHttpError,
  type RequestFailure,
} from "@/kernel/std/types/error-meta.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { recordGoalVerdict } from "./goal-verdict.ts";
import {
  buildStopConditionUserPrompt,
  clampVerdictRequest,
  EVALUATOR_MAX_TRANSCRIPT_TOKENS,
  EVALUATOR_TRANSCRIPT_RATIO,
  parseStopConditionVerdict,
  STOP_CONDITION_SYSTEM_PROMPT,
  type StopConditionVerdict,
  stopConditionFeedback,
  truncateTranscriptForEvaluator,
} from "./stop-hook-classifier.ts";
import { type GoalCheckOutcome, requestFailureOf } from "./turn/turn-ending.ts";
import { turnNotice } from "./turn-notice.ts";

/** How long a goal check may run before the turn ends without its verdict. */
export const GOAL_CHECK_TIMEOUT_MS = 30_000;

export interface GoalEvaluationResult {
  outcome: Exclude<GoalCheckOutcome, "deferred">;
  reason?: string | undefined;
  iteration: number;
  /** An unmet verdict on a paused goal: counted, but it does not send the model back. */
  paused?: true;
}

export interface GoalEvalDeps {
  session: Session;
  config: UserConfig;
  ctx: RequestContext;
  cancelled: () => boolean;
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}

interface ClassifierAttemptStats {
  budgetAttempt: number;
  initialBudgetTokens: number;
  finalBudgetTokens: number;
  inputMessageCount: number;
  estimatedInputTokens: number;
}

class ClassifierStreamError extends Error {
  readonly meta: ErrorMeta | undefined;
  constructor(message: string, meta?: ErrorMeta) {
    super(message);
    this.name = "ClassifierStreamError";
    this.meta = meta;
  }
}

export class InvalidVerdictError extends Error {
  constructor() {
    super("response was not a valid verdict JSON object");
    this.name = "InvalidVerdictError";
  }
}

function isClassifierContextOverflow(err: unknown): boolean {
  const root = unwrapRootError(err);
  if (root instanceof ClassifierStreamError) {
    return requestFailureOf(root.meta) === "context_full";
  }
  return isContextWindowExceeded(root);
}

function unwrapRootError(err: unknown): unknown {
  let current = err;
  const seen = new Set<unknown>();
  while (
    current instanceof Error &&
    current.cause !== undefined &&
    current.cause !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (
      current instanceof ClassifierStreamError ||
      current instanceof QuotaExhaustedError ||
      current instanceof InvalidVerdictError ||
      current instanceof ProviderHttpError
    ) {
      return current;
    }
    current = current.cause;
  }
  return current;
}

interface SanitizedEvalFailure extends ProviderErrorNames {
  errorCategory: GoalCheckErrorCategory;
  errorClass?: ErrorClass | ProviderErrorClass;
  failure?: RequestFailure;
  status?: number;
  reason: string;
}

/** `api_error:other:rejected:http_400:invalid_request_error:invalid_value:input[3]` */
function formatSanitizedFailureReason(
  input: ProviderErrorNames & {
    errorCategory: GoalCheckErrorCategory;
    errorClass?: ErrorClass | ProviderErrorClass | undefined;
    failure?: RequestFailure | undefined;
    status?: number | undefined;
  },
): string {
  return [
    input.errorCategory,
    input.errorClass,
    input.failure,
    input.status !== undefined ? `http_${input.status}` : undefined,
    input.errorType,
    input.errorCode,
    input.errorParam,
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(":");
}

function classifyGoalEvalFailure(
  err: unknown,
  provider: string,
  model: string,
): SanitizedEvalFailure {
  const root = unwrapRootError(err);
  if (root instanceof InvalidVerdictError) {
    return {
      errorCategory: "invalid_verdict",
      reason: "invalid_verdict",
    };
  }
  if (root instanceof QuotaExhaustedError) {
    return {
      errorCategory: "quota_exhausted",
      errorClass: "quota_exhausted",
      failure: "usage_limit",
      reason: formatSanitizedFailureReason({
        errorCategory: "quota_exhausted",
        errorClass: "quota_exhausted",
        failure: "usage_limit",
      }),
    };
  }
  if (root instanceof ClassifierStreamError && root.meta !== undefined) {
    const failure = requestFailureOf(root.meta);
    const errorClass = root.meta.errorClass;
    const status = root.meta.providerContext?.status;
    const names = errorNamesOf(root.meta.providerContext);
    const errorCategory: GoalCheckErrorCategory =
      failure === "context_full" ? "context_overflow" : "api_error";
    return {
      errorCategory,
      errorClass,
      failure,
      ...(status !== undefined ? { status } : {}),
      ...names,
      reason: formatSanitizedFailureReason({
        errorCategory,
        errorClass,
        failure,
        status,
        ...names,
      }),
    };
  }
  const resolved = resolveProviderError({
    provider,
    model,
    ...(root instanceof ProviderHttpError
      ? {
          status: root.status,
          body: root.body,
          headers: root.headers,
        }
      : {}),
    error: root,
  });
  const names = root instanceof ProviderHttpError ? providerErrorNames(root.body) : {};
  let errorCategory: GoalCheckErrorCategory = "api_error";
  if (resolved.class === "context_overflow" || resolved.failure === "context_full") {
    errorCategory = "context_overflow";
  } else if (resolved.class === "quota_exhausted") {
    errorCategory = "quota_exhausted";
  }
  return {
    errorCategory,
    errorClass: resolved.class,
    failure: resolved.failure,
    ...(resolved.status !== undefined ? { status: resolved.status } : {}),
    ...names,
    reason: formatSanitizedFailureReason({
      errorCategory,
      errorClass: resolved.class,
      failure: resolved.failure,
      status: resolved.status,
      ...names,
    }),
  };
}

function errorNamesOf(context: ProviderErrorNames | undefined): ProviderErrorNames {
  if (context === undefined) return {};
  const { errorCode, errorType, errorParam } = context;
  return {
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(errorType !== undefined ? { errorType } : {}),
    ...(errorParam !== undefined ? { errorParam } : {}),
  };
}

/**
 * A request the provider refused with an HTTP status, for a reason other than a
 * full context or a quota, may succeed on another model; the session's own
 * model is asked once before the check counts as failed.
 */
function retriesOnSessionModel(failure: SanitizedEvalFailure): boolean {
  return failure.errorCategory === "api_error" && failure.status !== undefined;
}

function sameRoute(left: EffortRoute, right: EffortRoute): boolean {
  return left.provider === right.provider && left.model === right.model;
}

async function runPromptClassifierInternal(
  deps: GoalEvalDeps,
  route: EffortRoute,
  condition: string,
  onStats?: (stats: ClassifierAttemptStats) => void,
): Promise<StopConditionVerdict> {
  const ctx: RequestContext = {
    ...deps.ctx,
    provider: route.provider,
    model: route.model,
    agentic: false,
    effort: route.effort,
    disableThinking: true,
  };
  if (deps.abortSignal) ctx.abortSignal = deps.abortSignal;
  const provider = providers.get(ctx.provider);
  const harness: ComposedHarness = {
    layers: [{ name: "stop-hook-classifier", body: STOP_CONDITION_SYSTEM_PROMPT }],
    combined: STOP_CONDITION_SYSTEM_PROMPT,
    systemBlocks: [{ text: STOP_CONDITION_SYSTEM_PROMPT }],
    userPrepend: [],
    midSystemPromotion: "off",
  };
  const evaluatorWindow =
    findModel({ provider: ctx.provider, model: ctx.model })?.contextWindow ?? 200_000;
  const baseBudget = Math.min(
    Math.floor(evaluatorWindow * EVALUATOR_TRANSCRIPT_RATIO),
    EVALUATOR_MAX_TRANSCRIPT_TOKENS,
  );
  const runOnce = async (budgetTokens: number, budgetAttempt: number): Promise<string> => {
    const truncated = truncateTranscriptForEvaluator(deps.session.messages, budgetTokens);
    onStats?.({
      budgetAttempt,
      initialBudgetTokens: baseBudget,
      finalBudgetTokens: budgetTokens,
      inputMessageCount: truncated.length,
      estimatedInputTokens: estimateConversationTokens(truncated),
    });
    const conversation: Message[] = [
      ...truncated,
      {
        role: "user",
        content: [{ type: "text", text: buildStopConditionUserPrompt(condition) }],
      },
    ];
    const composed = provider.composeMessages(harness, sanitizeMessages(conversation), ctx);
    const body = clampVerdictRequest(provider.translateRequest(ctx, composed, []), ctx.provider);

    let responseText = "";
    let outputTokens = 0;
    for await (const ev of streamWithRetry(ctx, provider, body)) {
      if (ev.kind === "text_delta") responseText += ev.text;
      else if (ev.kind === "usage") outputTokens = ev.outputTokens ?? outputTokens;
      else if (ev.kind === "stream_reset") responseText = "";
      else if (ev.kind === "quota_exhausted") {
        throw new QuotaExhaustedError({
          provider: ev.provider,
          model: ev.model,
          resetEpochMs: ev.resetEpochMs,
          message: ev.message,
        });
      } else if (ev.kind === "error") {
        throw new ClassifierStreamError(ev.error, ev.meta);
      } else if (ev.kind === "message_stop") {
        break;
      }
    }
    addSessionOutputTokens(deps.session.id, outputTokens);
    return responseText;
  };

  let responseText: string;
  try {
    responseText = await runOnce(baseBudget, 1);
  } catch (err) {
    if (
      deps.cancelled() ||
      ctx.abortSignal?.aborted ||
      !isClassifierContextOverflow(err) ||
      deps.session.messages.length === 0
    ) {
      throw err;
    }
    responseText = await runOnce(Math.max(1, Math.floor(baseBudget / 2)), 2);
  }
  const verdict = parseStopConditionVerdict(responseText);
  if (verdict === null) {
    throw new InvalidVerdictError();
  }
  return verdict;
}

export async function runPromptClassifier(
  deps: GoalEvalDeps,
  condition: string,
): Promise<StopConditionVerdict> {
  return runPromptClassifierInternal(
    deps,
    { ...shortTextRoute(deps.ctx), effort: null },
    condition,
  );
}

/**
 * Hands the model what an unmet verdict found, as a meta message the session
 * keeps: a resumed conversation reads it between the reply it judged and the
 * next one, and its record lands before the verdict's.
 */
async function joinUnmetFeedback(
  deps: GoalEvalDeps,
  condition: string,
  reason: string | undefined,
): Promise<void> {
  const feedback = stopConditionFeedback({ condition, reason, messages: deps.session.messages });
  const { provider, model, permissionMode } = deps.ctx;
  const record = modelOnlyMessageRecord(feedback, nowIso(), { provider, model, permissionMode });
  await joinMetaMessages(deps.session, [record]).catch(() => {});
}

export async function* evaluateGoal(
  deps: GoalEvalDeps,
): AsyncGenerator<AgentEvent, GoalEvaluationResult | undefined> {
  const goal = getActiveGoal(deps.session.id);
  if (!goal) return undefined;
  // The verdict this check would be; only a verdict that arrives counts it.
  const iteration = goal.iterations + 1;
  yield { kind: "goal_eval_start", condition: goal.condition, iteration };

  const evaluatorRoute = goalEvaluatorRoute(deps.ctx);
  const sessionRoute: EffortRoute = {
    provider: deps.ctx.provider,
    model: deps.ctx.model,
    effort: deps.ctx.effort,
  };
  let attemptRoute = evaluatorRoute;
  const startedAtMs = Date.now();
  const sessionMessageCount = deps.session.messages.length;
  const estimatedSessionTokens = estimateConversationTokens(deps.session.messages);
  let stats: ClassifierAttemptStats = {
    budgetAttempt: 0,
    initialBudgetTokens: 0,
    finalBudgetTokens: 0,
    inputMessageCount: 0,
    estimatedInputTokens: 0,
  };
  const recordOutcome = (
    outcome: GoalCheckDiagnosticOutcome,
    failure?: SanitizedEvalFailure & { retriedOnSessionModel?: true },
  ): void => {
    const finishedAtMs = Date.now();
    recordGoalCheckDiagnostic(deps.session.id, {
      at: new Date(finishedAtMs).toISOString(),
      startedAt: new Date(startedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      iteration,
      provider: attemptRoute.provider,
      model: attemptRoute.model,
      sessionMessageCount,
      estimatedSessionTokens,
      ...stats,
      outcome,
      ...failure,
    });
  };

  // The check gets its own deadline; the turn's signal still cancels it.
  const check = new AbortController();
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    check.abort("goal-check-timeout");
  }, deps.timeoutMs ?? GOAL_CHECK_TIMEOUT_MS);
  const stopWithTurn = (): void => check.abort(deps.abortSignal?.reason);
  if (deps.abortSignal?.aborted) stopWithTurn();
  else deps.abortSignal?.addEventListener("abort", stopWithTurn, { once: true });
  const judge = (route: EffortRoute): Promise<StopConditionVerdict> =>
    runPromptClassifierInternal(
      { ...deps, abortSignal: check.signal },
      route,
      goal.condition,
      (next) => {
        stats = next;
      },
    );
  let verdict: StopConditionVerdict;
  try {
    try {
      verdict = await judge(evaluatorRoute);
    } catch (err) {
      const failure = classifyGoalEvalFailure(err, evaluatorRoute.provider, evaluatorRoute.model);
      const interrupted = timedOut || deps.cancelled() || deps.abortSignal?.aborted === true;
      if (interrupted || !retriesOnSessionModel(failure) || sameRoute(evaluatorRoute, sessionRoute))
        throw err;
      recordOutcome("failed", { ...failure, retriedOnSessionModel: true });
      attemptRoute = sessionRoute;
      verdict = await judge(sessionRoute);
    }
    if (check.signal.aborted || deps.cancelled()) throw new Error("goal check interrupted");
  } catch (err) {
    if (timedOut) {
      recordOutcome("timed_out", { errorCategory: "timeout", reason: "timeout" });
      return { outcome: "timed_out", reason: "timeout", iteration };
    }
    if (deps.cancelled() || deps.abortSignal?.aborted) {
      recordOutcome("cancelled", { errorCategory: "cancelled", reason: "cancelled" });
      return undefined;
    }
    const classified = classifyGoalEvalFailure(err, attemptRoute.provider, attemptRoute.model);
    recordOutcome("failed", classified);
    yield turnNotice(deps.session, `Goal check failed · ${classified.reason}`, "warning");
    const rootErr = unwrapRootError(err);
    if (rootErr instanceof QuotaExhaustedError) {
      yield {
        kind: "quota_exhausted",
        provider: rootErr.provider,
        model: rootErr.model,
        resetEpochMs: rootErr.resetEpochMs,
        message: rootErr.message,
      };
    }
    return { outcome: "failed", reason: classified.reason, iteration };
  } finally {
    clearTimeout(deadline);
    deps.abortSignal?.removeEventListener("abort", stopWithTurn);
  }
  const reason = verdict.reason;
  const statedReason = reason !== undefined ? { reason } : {};
  const spent = {
    durationMs: Math.max(0, Date.now() - goal.setAt),
    tokens: Math.max(0, sessionOutputTokens(deps.session.id) - goal.tokensAtStart),
  };
  if (verdict.ok) {
    recordOutcome("met");
    clearActiveGoal(deps.session.id);
    yield await recordGoalVerdict(deps.session, {
      outcome: "met",
      condition: goal.condition,
      iteration,
      ...statedReason,
      ...spent,
    });
    return { outcome: "met", iteration };
  }

  if (verdict.impossible === true) {
    recordOutcome("impossible");
    clearActiveGoal(deps.session.id);
    yield await recordGoalVerdict(deps.session, {
      outcome: "failed",
      condition: goal.condition,
      iteration,
      ...statedReason,
      ...spent,
    });
    return { outcome: "impossible", reason, iteration };
  }

  recordOutcome("not_met");
  if (goal.paused !== undefined) {
    recordUnmetVerdict(deps.session.id, reason);
    return { outcome: "not_met", reason, iteration, paused: true };
  }
  await joinUnmetFeedback(deps, goal.condition, reason);
  recordUnmetVerdict(deps.session.id, reason);
  yield await recordGoalVerdict(deps.session, {
    outcome: "not_met",
    condition: goal.condition,
    iteration,
    ...statedReason,
  });
  return { outcome: "not_met", reason, iteration };
}
