import { isSessionSignInStop } from "@/engine/accounts/session-sign-in.ts";
import {
  formatProviderError,
  resolveProviderError,
} from "@/engine/providers/_shared/provider-error.ts";
import {
  DEFAULT_MAX_DELAY_MS,
  getRetryDelay,
  ProviderHttpError,
} from "@/engine/providers/_shared/retry.ts";
import { requestTooLargeMessage } from "@/engine/transport/_infra/classify/request-size.ts";
import { StreamSilenceError } from "@/kernel/std/stream/idle-timeout.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";

export interface ClassifyOptions {
  attempt?: number;
  provider?: string;
  model?: string;
  terminalReasons?: (error: ProviderHttpError) => string | null;
}

export type RetryDecisionDetailed =
  | {
      kind: "retry";
      delayMs: number;
      reason: string;
      /** What the failure means should the retries run out. */
      failure: RequestFailure;
      /** Attempts this failure may use in all, when its classification bounds it. */
      maxAttempts?: number;
      status?: number;
      message?: string;
    }
  | {
      kind: "fail";
      reason: string;
      failure: RequestFailure;
      userMessage?: string;
      status?: number;
      message?: string;
      quotaExhausted?: boolean;
      quotaResetEpochMs?: number | null;
    };

export function isContextWindowExceeded(error: unknown): boolean {
  if (!(error instanceof ProviderHttpError)) return false;
  return (
    resolveProviderError({
      provider: error.provider,
      status: error.status,
      body: error.body,
      error,
    }).class === "context_overflow"
  );
}

export function classifyProviderError(
  error: unknown,
  options: ClassifyOptions = {},
): RetryDecisionDetailed {
  const attempt = options.attempt ?? 1;
  if (error instanceof StreamSilenceError) {
    const reason = `${error.scope} stream idle ${error.silenceMs}ms`;
    // Keepalives prove the connection is alive, so content silence usually
    // means the model is wedged; one reconnect on a fresh connection rules out
    // a stuck pooled socket before giving up. Without that proof, the content
    // deadline may fire before the quiet-provider byte deadline and
    // reconnecting can recover.
    if (error.scope === "content" && error.keepaliveProven) {
      if (attempt === 1) {
        return {
          kind: "retry",
          delayMs: getRetryDelay(attempt),
          reason: `${reason} — reconnecting on a fresh connection`,
          failure: "transient",
          maxAttempts: 2,
        };
      }
      const abortReason = `${reason} — aborting (live connection, no model output)`;
      return {
        kind: "fail",
        reason: abortReason,
        failure: "transient",
        userMessage: abortReason,
        message: abortReason,
      };
    }
    return {
      kind: "retry",
      delayMs: getRetryDelay(attempt),
      reason: `${reason} — reconnecting`,
      failure: "transient",
    };
  }

  if (isSessionSignInStop(error))
    return {
      kind: "fail",
      reason: error.message,
      failure: "unclassified",
      userMessage: error.message,
      message: error.message,
    };

  if (error instanceof ProviderHttpError) {
    const terminalReason = options.terminalReasons?.(error);
    if (terminalReason) {
      return {
        kind: "fail",
        reason: terminalReason,
        failure: "unclassified",
        userMessage: terminalReason,
        status: error.status,
        message: terminalReason,
      };
    }
  }

  const classified = resolveProviderError({
    provider:
      options.provider ?? (error instanceof ProviderHttpError ? error.provider : "provider"),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(error instanceof ProviderHttpError
      ? {
          status: error.status,
          body: error.body,
          headers: error.headers,
        }
      : {}),
    error,
  });
  const formatted = formatProviderError(classified);

  if (classified.retryable) {
    const schedule = classified.retrySchedule;
    return {
      kind: "retry",
      delayMs: getRetryDelay(
        attempt,
        classified.retryAfterMs ?? null,
        DEFAULT_MAX_DELAY_MS,
        schedule?.baseDelayMs,
      ),
      reason: formatted,
      failure: classified.failure,
      ...(schedule !== undefined ? { maxAttempts: schedule.maxAttempts } : {}),
      ...(classified.status !== undefined ? { status: classified.status } : {}),
      message: classified.detail,
    };
  }

  if (classified.class === "request_too_large") {
    return {
      kind: "fail",
      reason: "request_too_large",
      failure: classified.failure,
      userMessage: requestTooLargeMessage(),
      ...(classified.status !== undefined ? { status: classified.status } : {}),
      message: classified.detail,
    };
  }

  if (classified.class === "context_overflow") {
    return {
      kind: "fail",
      reason: "context_window_exceeded",
      failure: classified.failure,
      userMessage: `${classified.detail}\nRun /compact, switch to a model with a larger context window, or start a new session.`,
      ...(classified.status !== undefined ? { status: classified.status } : {}),
      message: classified.detail,
    };
  }

  if (classified.class === "quota_exhausted") {
    return {
      kind: "fail",
      reason: "quota_exhausted",
      failure: classified.failure,
      userMessage: formatted,
      ...(classified.status !== undefined ? { status: classified.status } : {}),
      message: classified.detail,
      quotaExhausted: true,
      quotaResetEpochMs: classified.quotaResetEpochMs ?? null,
    };
  }

  return {
    kind: "fail",
    reason: classified.detail,
    failure: classified.failure,
    userMessage: formatted,
    ...(classified.status !== undefined ? { status: classified.status } : {}),
    message: classified.detail,
  };
}
