import { type SessionSignInRef, sessionSignInStop } from "@/engine/accounts/session-sign-in.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

/** The error code of a prompt that stopped because its provider's quota is exhausted. */
export const QUOTA_STOP = -32004;

/** The error code of a prompt that stopped because the session's sign-in cannot be used. */
export const SIGN_IN_STOP = -32005;

export interface SignInStop {
  reason: "gone" | "expired" | "held";
  provider: string;
  signIn: string;
}

/** The sign-in stop a failed prompt ended on, when its failure is the stop's own sentence. */
export function signInStopOf(
  session: SessionSignInRef,
  provider: ProviderId,
  failure: string,
): SignInStop | undefined {
  const stop = sessionSignInStop(session, provider);
  if (stop === null || stop.message !== failure) return undefined;
  return { reason: stop.reason, provider: stop.provider, signIn: stop.signIn };
}

export interface QuotaStop {
  reason: "quota";
  provider: string;
  /** Present only when the provider said when the quota resets. */
  resetsAt?: string;
}

/** The quota stop a provider's exhaustion event describes; a rate limit is never one. */
export function quotaStopOf(
  event: Extract<ProviderEvent, { kind: "quota_exhausted" }>,
): QuotaStop | undefined {
  if (event.reason === "rate_limited") return undefined;
  const resetsAt = event.resetEpochMs;
  return {
    reason: "quota",
    provider: event.provider,
    ...(resetsAt !== null && Number.isFinite(resetsAt)
      ? { resetsAt: new Date(resetsAt).toISOString() }
      : {}),
  };
}
