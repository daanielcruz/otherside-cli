import {
  beginPromptCacheAttempt,
  finishPromptCacheAttempt,
  recordPromptCacheEvent,
} from "@/devtools/prompt-cache.ts";
import { sessionQuotaAccount } from "@/engine/accounts/quota-account.ts";
import { withholdRefusal } from "@/engine/contract/defaults/withheld-refusals.ts";
import type {
  ProviderStreamAttempt,
  RequestBuildOptions,
  RequestRecovery,
  RetryBudget,
  RetryDecision,
} from "@/engine/contract/types.ts";
import {
  formatProviderError,
  type ResolvedProviderError,
  resolveProviderError,
} from "@/engine/providers/_shared/provider-error.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_DELAY_MS,
  getRetryDelay,
  isRetryableNetworkError,
} from "@/engine/providers/_shared/retry.ts";
import { recordServerQuotaRefusal } from "@/engine/session/usage/limits.ts";
import { markProviderCooldown } from "@/engine/session/usage/provider-health.ts";
import {
  classifyProviderError,
  type RetryDecisionDetailed,
} from "@/engine/transport/_infra/classify/classify.ts";
import { classifyError } from "@/engine/transport/_infra/classify/error-classifier.ts";
import {
  assessRequestBody,
  requestTooLargeMessage,
} from "@/engine/transport/_infra/classify/request-size.ts";
import { RequestWaitTracker } from "@/engine/transport/_infra/classify/waiting.ts";
import { StreamSilenceError } from "@/kernel/std/stream/idle-timeout.ts";
import { ProviderHttpError, RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestSigner } from "@/kernel/std/types/quota-account.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface StreamRunner {
  startStreamAttempt: (ctx: RequestContext, body: unknown) => ProviderStreamAttempt;
  recoverableError: (err: unknown, ctx: RequestContext, attempt?: number) => RetryDecision;
  createRequestRecovery?: (ctx: RequestContext) => RequestRecovery | undefined;
  retryBudget?: (ctx: RequestContext) => RetryBudget | undefined;
  getResumeBody?: (ctx: RequestContext, originalBody: unknown) => unknown | null;
}

export { DEFAULT_MAX_ATTEMPTS };

export const DEFAULT_RETRY_BUDGET_MS = 180_000;
export const SIDE_QUESTION_MAX_ATTEMPTS = 6;

// Silence detection spends its whole deadline observing the quiet stream, so
// the elapsed budget can drain before the first reconnect ever runs. Silent
// streams therefore keep a guaranteed retry floor, and reconnect promptly —
// a dead socket gains nothing from exponential backoff.
export const STREAM_SILENCE_MIN_ATTEMPTS = 3;
export const STREAM_SILENCE_RETRY_DELAY_MS = 1_000;

// A reply that had started and then fails gets resent: a long reply dropped by a
// flaky network recovers that way. The same failure after progress, again and
// again, is the service ending the reply at the same point, and every resend
// pays for the whole reply anew.
export const STARTED_REPLY_MAX_ATTEMPTS = 3;

/** Consecutive failures of one kind, each after the reply had started. */
interface StartedReplyFailures {
  kind: string;
  count: number;
}

export function retryBudgetExhausted(input: {
  attempts: number;
  maxAttempts: number;
  elapsedMs: number;
  nextDelayMs: number;
  maxElapsedMs: number;
  minAttempts?: number;
}): boolean {
  if (input.attempts >= input.maxAttempts) return true;
  if (input.attempts < (input.minAttempts ?? 0)) return false;
  return input.elapsedMs + input.nextDelayMs > input.maxElapsedMs;
}

// Shared with tui-observer.ts: what counts as "genuine content" for retry-banner
// visibility (D2) matches what counts as content for resume-vs-reset (this file) —
// the same narrow set of user-visible/generation-bearing kinds. Only accepts a
// bare `kind` field so callers can pass the wider AgentEvent union too.
export function isContentEvent(ev: { kind: string }): boolean {
  return (
    ev.kind === "text_delta" ||
    ev.kind === "thinking_delta" ||
    ev.kind === "tool_call_start" ||
    ev.kind === "tool_call_complete"
  );
}

/** Failures of the same kind share it: the class, status and wording, the silence scope, or the socket code. */
function failureKind(err: unknown, classified: ResolvedProviderError): string {
  if (err instanceof StreamSilenceError) return `silence:${err.scope}`;
  const code = (err as { code?: unknown } | null)?.code;
  const signature =
    err instanceof ProviderHttpError ? classified.detail : typeof code === "string" ? code : "";
  return `${classified.class}:${classified.status ?? ""}:${signature}`;
}

/** A failure after progress extends a run of its kind; any other kind of failure ends the run. */
function countStartedReplyFailure(
  run: StartedReplyFailures | null,
  kind: string,
  progressed: boolean,
): StartedReplyFailures | null {
  if (progressed) return run?.kind === kind ? { kind, count: run.count + 1 } : { kind, count: 1 };
  return run?.kind === kind ? run : null;
}

function failureCause(err: unknown, classified: ResolvedProviderError): string {
  if (err instanceof StreamSilenceError) {
    return `no data arrived for ${Math.round(err.silenceMs / 1_000)} s`;
  }
  return formatProviderError(classified);
}

function startedReplyResentText(cause: string, resend: number, resends: number): string {
  return `The reply was cut off after it had started (${cause}). Its partial output was discarded and it is being sent again (resend ${resend} of ${resends}).`;
}

function startedReplyCutOffText(cutOffs: number, cause: string): string {
  return `The reply was cut off ${cutOffs} times after it had started, each time the same way (${cause}). It was not sent again; send a message to try again.`;
}

/**
 * The attempt at which a silent stream's retries stop: every silent attempt
 * spends its whole deadline, so the elapsed budget past the floor is known ahead.
 */
function silentAttemptLimit(input: {
  nextAttempt: number;
  attemptLimit: number;
  elapsedMs: number;
  silenceMs: number;
  maxElapsedMs: number;
}): number {
  const perAttemptMs = input.silenceMs + STREAM_SILENCE_RETRY_DELAY_MS;
  let limit = Math.max(input.nextAttempt, STREAM_SILENCE_MIN_ATTEMPTS);
  while (
    limit < input.attemptLimit &&
    input.elapsedMs + (limit - input.nextAttempt) * perAttemptMs + STREAM_SILENCE_RETRY_DELAY_MS <=
      input.maxElapsedMs
  ) {
    limit += 1;
  }
  return Math.min(limit, input.attemptLimit);
}

function maxAttemptsFromEnv(): number | undefined {
  const raw = process.env.OTHERSIDE_MAX_RETRIES;
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 50) return parsed;
  return undefined;
}

export interface StreamRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxElapsedMs?: number;
  /** Publishes what the request waits on for the session's readers: its main conversation only. */
  reportWaiting?: boolean;
}

export async function* streamWithRetry(
  ctx: RequestContext,
  provider: StreamRunner,
  buildBody: ((options?: RequestBuildOptions) => unknown) | unknown,
  opts?: StreamRetryOptions,
): AsyncIterable<ProviderEvent> {
  if (opts?.reportWaiting !== true) {
    yield* retryingStream(ctx, provider, buildBody, opts, null);
    return;
  }
  const wait = new RequestWaitTracker(ctx);
  try {
    yield* retryingStream(ctx, provider, buildBody, opts, wait);
  } finally {
    wait.finish(ctx.abortSignal?.aborted === true);
  }
}

async function* retryingStream(
  ctx: RequestContext,
  provider: StreamRunner,
  buildBody: ((options?: RequestBuildOptions) => unknown) | unknown,
  opts: StreamRetryOptions | undefined,
  wait: RequestWaitTracker | null,
): AsyncIterable<ProviderEvent> {
  const recovery = provider.createRequestRecovery?.(ctx);
  const budget = provider.retryBudget?.(ctx);
  const maxAttempts =
    opts?.maxAttempts ?? maxAttemptsFromEnv() ?? budget?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = opts?.baseDelayMs;
  const maxElapsedMs = opts?.maxElapsedMs ?? budget?.maxElapsedMs ?? DEFAULT_RETRY_BUDGET_MS;
  // Anchors the elapsed retry budget. Restamped whenever a failing attempt had
  // already produced content: the budget exists to stop hopeless thrashing, and
  // a stream that ran successfully for longer than the budget must not arrive
  // at its first disconnect with every retry already spent.
  let retryWindowStartedAt = Date.now();
  const abortSignal = ctx.abortSignal;
  const isBuilder = typeof buildBody === "function";
  let attempts = 0;
  let emittedContent = false;
  let pendingResumeBody: unknown | null = null;
  let startedReplyFailures: StartedReplyFailures | null = null;
  while (true) {
    if (abortSignal?.aborted) throw new Error("aborted");
    const resumed = pendingResumeBody !== null;
    const builtBody = resumed
      ? pendingResumeBody
      : isBuilder
        ? (buildBody as (options?: RequestBuildOptions) => unknown)(recovery?.buildOptions?.())
        : buildBody;
    const body = recovery ? recovery.prepare(builtBody) : builtBody;
    pendingResumeBody = null;
    const cacheAttempt = beginPromptCacheAttempt({
      ctx,
      body,
      attempt: attempts + 1,
      resumed,
    });
    let streamAttempt: ProviderStreamAttempt | null = null;
    let streamCompleted = false;
    let attemptProgressed = false;
    // A sign-in switch mid-request must never attribute this attempt's refusal or
    // cooldown to another account: the stream says who signed, and until it has,
    // the attempt is the account's the session was on when it began.
    const signer: RequestSigner = { account: sessionQuotaAccount(ctx, ctx.provider) };
    ctx.signer = signer;
    try {
      wait?.attemptStarted();
      streamAttempt = provider.startStreamAttempt(ctx, body);
      for await (const ev of streamAttempt.events) {
        wait?.event(ev.kind);
        if (isContentEvent(ev)) {
          emittedContent = true;
          attemptProgressed = true;
        }
        if (ev.kind === "message_start" && ev.requestId === undefined && ctx.responseRequestId) {
          ev.requestId = ctx.responseRequestId;
        }
        recordPromptCacheEvent(cacheAttempt, ev);
        if (ev.kind === "message_stop" && ev.stop_reason === "refusal")
          withholdRefusal([ev.refusal]);
        yield ev;
      }
      streamCompleted = true;
      finishPromptCacheAttempt(cacheAttempt, "completed");
      return;
    } catch (err) {
      streamAttempt?.abort(err);
      finishPromptCacheAttempt(cacheAttempt, abortSignal?.aborted ? "aborted" : "transport_error");
      if (abortSignal?.aborted) throw err;
      // A quiet or closed connection both leave a pooled socket the pool still
      // thinks is healthy: a quiet one stalls the same way again, a closed one
      // was reaped while idle and fails again on reuse. Sticky so every
      // remaining attempt of this request bypasses the pool.
      if (err instanceof StreamSilenceError || isRetryableNetworkError(err)) {
        ctx.freshConnection = true;
      }
      const decision = provider.recoverableError(err, ctx, attempts + 1);
      const effectiveDecision: RetryDecision = decision;
      const nextAttempt = attempts + 1;
      const classified = resolveProviderError({
        provider: ctx.provider,
        model: ctx.model,
        ...(err instanceof ProviderHttpError
          ? {
              status: err.status,
              body: err.body,
              headers: {
                "retry-after": err.retryAfterHeader,
                "x-should-retry": err.shouldRetryHeader,
              },
            }
          : {}),
        error: err,
      });
      startedReplyFailures = countStartedReplyFailure(
        startedReplyFailures,
        failureKind(err, classified),
        attemptProgressed,
      );
      const startedReplyLimit =
        attemptProgressed && startedReplyFailures !== null
          ? nextAttempt + STARTED_REPLY_MAX_ATTEMPTS - startedReplyFailures.count
          : Number.POSITIVE_INFINITY;
      const sharedLimit = Math.min(
        maxAttempts,
        decision.kind === "retry" ? (decision.maxAttempts ?? maxAttempts) : maxAttempts,
        startedReplyLimit,
      );
      const silentStream = err instanceof StreamSilenceError;
      const delayMs =
        decision.kind !== "retry"
          ? 0
          : silentStream
            ? STREAM_SILENCE_RETRY_DELAY_MS
            : typeof decision.delayMs === "number"
              ? decision.delayMs
              : getRetryDelay(nextAttempt, null, DEFAULT_MAX_DELAY_MS, baseDelayMs);
      if (attemptProgressed) retryWindowStartedAt = Date.now();
      const elapsedMs = Date.now() - retryWindowStartedAt;
      const attemptLimit =
        err instanceof StreamSilenceError
          ? silentAttemptLimit({
              nextAttempt,
              attemptLimit: sharedLimit,
              elapsedMs,
              silenceMs: err.silenceMs,
              maxElapsedMs,
            })
          : sharedLimit;
      const cutOff = startedReplyLimit <= nextAttempt;
      const exhausted = retryBudgetExhausted({
        attempts: nextAttempt,
        maxAttempts: attemptLimit,
        elapsedMs,
        nextDelayMs: delayMs,
        maxElapsedMs,
        ...(silentStream ? { minAttempts: STREAM_SILENCE_MIN_ATTEMPTS } : {}),
      });
      const recoveryAction = recovery?.recover({
        error: err,
        body,
        retrying: decision.kind === "retry" && !exhausted,
      });
      if (recoveryAction) {
        startedReplyFailures = null;
        if (recoveryAction === "fallback") {
          attempts = 0;
          retryWindowStartedAt = Date.now();
        }
        if (emittedContent) {
          yield { kind: "stream_reset", reason: "request recovery", attempt: nextAttempt };
          emittedContent = false;
        }
        continue;
      }
      let discardedReply = false;
      if (decision.kind === "retry" && emittedContent) {
        const resumeBody = provider.getResumeBody?.(ctx, body) ?? null;
        if (resumeBody !== null) {
          pendingResumeBody = resumeBody;
        } else {
          // No server-side resume: discard the partial tail everywhere it was
          // accumulated (stream_reset) and re-send the original body. Idempotent —
          // the builder re-assembles from session.messages, which has not committed
          // this turn (the wire committer resets on this same event). Emitted before
          // retry_status so consumers drop partial state before the retry banner.
          yield {
            kind: "stream_reset",
            reason: decision.reason ?? (err instanceof Error ? err.message : String(err)),
            attempt: attempts + 1,
          };
          emittedContent = false;
          discardedReply = true;
        }
      }
      if (effectiveDecision.kind === "retry") {
        attempts += 1;
        const throttled = classified.class === "rate_limit" || classified.class === "overloaded";
        if (exhausted && cutOff && !throttled && startedReplyFailures !== null) {
          yield startedReplyCutOff({
            ctx,
            err,
            cutOffs: startedReplyFailures.count,
            cause: failureCause(err, classified),
            attempt: attempts,
          });
          return;
        }
        if (exhausted) {
          const surfaceMessage = formatProviderError(classified, {
            retries: Math.max(0, attempts - 1),
            elapsedMs,
          });
          const detailed = classifyProviderError(err, {
            attempt: attempts,
            provider: ctx.provider,
            model: ctx.model,
          });
          const meta = classifyError({
            err,
            decision: detailed,
            provider: ctx.provider,
            model: ctx.model,
            attempt: attempts,
            source: "stream-retry",
          });
          if (throttled) {
            // A throttled or saturated model cools down alone: the provider's other
            // models stay routeable for concurrent work.
            markProviderCooldown(signer.account, null, "rate_limited", ctx.model);
            yield {
              kind: "quota_exhausted",
              provider: ctx.provider,
              model: ctx.model,
              resetEpochMs: err instanceof ProviderHttpError ? err.quotaResetEpochMs : null,
              message: surfaceMessage,
              meta,
              reason: "rate_limited",
            };
            return;
          }
          throw new RequestRetryExhaustedError(surfaceMessage, meta, err);
        }
        const detail = effectiveDecision as {
          status?: number;
          message?: string;
        };
        if (effectiveDecision.notice) {
          yield { kind: "turn_notice", text: effectiveDecision.notice, level: "notice" };
        }
        if (discardedReply && startedReplyFailures !== null) {
          yield {
            kind: "turn_notice",
            text: startedReplyResentText(
              failureCause(err, classified),
              startedReplyFailures.count,
              startedReplyFailures.count - 1 + attemptLimit - attempts,
            ),
            level: "notice",
          };
        }
        yield {
          kind: "retry_status",
          attempt: attempts,
          maxAttempts: attemptLimit,
          delayMs,
          reason: effectiveDecision.reason ?? (err instanceof Error ? err.message : String(err)),
          ...(typeof detail.status === "number" ? { status: detail.status } : {}),
          ...(typeof detail.message === "string" ? { message: detail.message } : {}),
        };
        if (delayMs > 0) {
          wait?.retryWaiting({
            attempt: attempts,
            maxAttempts: attemptLimit,
            nextAttemptAt: Date.now() + delayMs,
          });
          await new Promise<void>((resolve, reject) => {
            if (abortSignal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            let t: ReturnType<typeof setTimeout>;
            const onAbort = () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            };
            t = setTimeout(() => {
              abortSignal?.removeEventListener("abort", onAbort);
              resolve();
            }, delayMs);
            abortSignal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        continue;
      }
      if (effectiveDecision.kind === "fail") {
        const detail = effectiveDecision as {
          userMessage?: string;
          message?: string;
          status?: number;
          quotaExhausted?: boolean;
          quotaResetEpochMs?: number | null;
        };
        const errMsg = err instanceof Error ? err.message : String(err);
        const detailed = classifyProviderError(err, {
          attempt: attempts + 1,
          provider: ctx.provider,
          model: ctx.model,
        });
        // A size refusal is explained by the body that was refused: how big it was, how
        // much of it media, and so whether compacting can bring it under.
        const sizeGuidance =
          detailed.kind === "fail" && detailed.reason === "request_too_large"
            ? requestTooLargeMessage(assessRequestBody(body, ctx.provider))
            : undefined;
        const guidance = sizeGuidance ?? detail.userMessage;
        const surfaceMessage = guidance ?? detail.message ?? errMsg;
        // The provider decided this attempt is final; its guidance (what to do next) outranks
        // a generic classification of the raw error, even one that would have retried.
        const decided: RetryDecisionDetailed =
          guidance === undefined
            ? detailed
            : {
                kind: "fail",
                reason: sizeGuidance === undefined ? effectiveDecision.reason : detailed.reason,
                failure:
                  sizeGuidance === undefined
                    ? (effectiveDecision.failure ?? detailed.failure)
                    : detailed.failure,
                userMessage: guidance,
                ...(detailed.status !== undefined ? { status: detailed.status } : {}),
                ...(detailed.message !== undefined ? { message: detailed.message } : {}),
                // Guidance rewrites the wording, not the meaning: a quota that
                // was exhausted stays exhausted, so the surface keeps its
                // quota/billing shape instead of falling to the generic panel.
                ...(detailed.kind === "fail" && detailed.quotaExhausted === true
                  ? { quotaExhausted: true }
                  : {}),
                ...(detailed.kind === "fail" && detailed.quotaResetEpochMs !== undefined
                  ? { quotaResetEpochMs: detailed.quotaResetEpochMs }
                  : {}),
              };
        const meta = classifyError({
          err,
          decision: decided,
          provider: ctx.provider,
          model: ctx.model,
          attempt: attempts + 1,
          source: "stream-retry",
        });
        if (detail.quotaExhausted) {
          const isTransportRateLimit =
            err instanceof ProviderHttpError &&
            err.quotaExhausted === false &&
            (err.status === 429 || err.status === 529);

          if (isTransportRateLimit) {
            markProviderCooldown(signer.account, null, "rate_limited", ctx.model);
            yield {
              kind: "quota_exhausted",
              provider: ctx.provider,
              model: ctx.model,
              resetEpochMs: detail.quotaResetEpochMs ?? null,
              message: surfaceMessage,
              meta,
              reason: "rate_limited",
            };
          } else {
            const resetEpochMs = detail.quotaResetEpochMs ?? null;
            // Launch gates read the refusal until the reset the server named.
            if (resetEpochMs !== null && resetEpochMs > Date.now())
              recordServerQuotaRefusal(
                { provider: ctx.provider, model: ctx.model },
                resetEpochMs,
                Date.now(),
                signer.account,
              );
            yield {
              kind: "quota_exhausted",
              provider: ctx.provider,
              model: ctx.model,
              resetEpochMs,
              message: surfaceMessage,
              meta,
              account: signer.account,
              reason: "quota",
            };
          }
          return;
        }
        yield { kind: "error", error: surfaceMessage, meta };
        return;
      }
      throw err;
    } finally {
      if (!streamCompleted) {
        streamAttempt?.abort(abortSignal?.reason ?? new Error("stream attempt stopped"));
      }
      if (cacheAttempt && !cacheAttempt.finished) {
        finishPromptCacheAttempt(
          cacheAttempt,
          abortSignal?.aborted || cacheAttempt.stopReason === undefined ? "aborted" : "completed",
        );
      }
    }
  }
}

/** A reply that kept failing the same way after it had started: shown as such, with nothing retried for the user. */
function startedReplyCutOff(input: {
  ctx: RequestContext;
  err: unknown;
  cutOffs: number;
  cause: string;
  attempt: number;
}): Extract<ProviderEvent, { kind: "error" }> {
  const message = startedReplyCutOffText(input.cutOffs, input.cause);
  const meta = classifyError({
    err: input.err,
    decision: { kind: "fail", reason: message, failure: "rejected", userMessage: message },
    provider: input.ctx.provider,
    model: input.ctx.model,
    attempt: input.attempt,
    source: "stream-retry",
  });
  return {
    kind: "error",
    error: message,
    meta: {
      ...meta,
      title: "Reply cut off",
      summary: message,
      displayText: message,
      retryable: false,
      actions: [{ id: "cancel", label: "Cancel" }],
    },
  };
}
