import { sessionQuotaAccount, standardQuotaAccount } from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import type {
  UsageReset,
  UsageResetCapability,
  UsageResetOutcome,
  UsageResetResult,
  UsageResetStatus,
} from "@/engine/contract/usage-resets.ts";
import { accountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import {
  QUOTA_FAILURE_RETRY_COOLDOWN_MS,
  QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  refreshProviderQuota,
} from "@/engine/providers/quota-refresh.ts";
import { clearProviderQuotaObservations } from "@/engine/session/usage/limits.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";
import { credentialsSnapshot, subscribeCredentialChanges } from "@/kernel/storage/credentials.ts";

type QuotaStopEvent = Extract<ProviderEvent, { kind: "quota_exhausted" }>;

export const USAGE_RESET_MESSAGES: Readonly<Record<UsageResetOutcome, string>> = {
  reset: "Limits refilled. Send your message to continue.",
  already_used: "That reset was already used. Nothing was spent just now.",
  not_needed: "You are not at a limit this reset refills. Nothing was spent.",
  unavailable: "That reset is no longer available. Nothing was spent.",
  unconfirmed:
    "The reset could not be confirmed. Check your usage in a moment before trying again.",
  sign_in: "Sign in again to use a reset.",
};

const RESET_IN_PROGRESS = "A reset is already in progress.";

/** A quota stop reads the status once; the same stop again only after this long. */
export const STOP_READ_INTERVAL_MS = 10 * 60_000;
/** Failed reads in a row after which the same stop stops asking. */
export const STOP_READ_FAILURE_LIMIT = 3;
/** How long an attempt whose answer was lost keeps its key for the same reset. */
export const UNCONFIRMED_ATTEMPT_KEPT_MS = 10 * 60_000;

/** A reset in the shape the account usage snapshot carries. */
export interface ResetOffer {
  id: string;
  label: string;
  refills: string;
  cost: { kind: "counted" };
  left: number;
  expiresAt?: string;
  usable: boolean;
  note?: string;
}

export interface AccountUsageResets {
  available: number;
  offers: ResetOffer[];
  checkedAt: string;
  renewsAt?: string;
}

interface KnownResetStatus {
  status: UsageResetStatus;
  checkedAtEpochMs: number;
}

/** What one status read did: the provider answered, failed, or was not asked. */
export type ResetStatusRead = "read" | "failed" | "skipped";

interface StopRead {
  atEpochMs: number;
  failures: number;
}

/** Everything known for one provider's account; replaced whole when the account changes. */
interface ProviderResets {
  account: string;
  known?: KnownResetStatus;
  lastFailureAtEpochMs?: number;
  read?: Promise<ResetStatusRead>;
  attempting: boolean;
  keptAttempts: Map<string, { attempt: string; untilEpochMs: number }>;
  stopReads: Map<string, StopRead>;
}

const states = new Map<ProviderId, ProviderResets>();
const listeners = new Set<() => void>();
const testCapabilities = new Map<ProviderId, UsageResetCapability>();
let nowFn: () => number = () => Date.now();

subscribeCredentialChanges((provider) => {
  if (states.has(provider)) stateOf(provider);
});

export function subscribeUsageResets(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(): void {
  for (const listener of listeners) listener();
}

function capabilityOf(provider: ProviderId): UsageResetCapability | undefined {
  return testCapabilities.get(provider) ?? getProviderConfig(provider)?.usageResets;
}

/** The capability, when the stored sign-in can ask. */
function readyCapability(provider: ProviderId): UsageResetCapability | undefined {
  const capability = capabilityOf(provider);
  return capability?.ready(credentialsSnapshot()) ? capability : undefined;
}

/**
 * Whether a reset can refill `account`: a reset is asked for and spent with the
 * standard sign-in, so its status says nothing about any other account.
 */
export function resetsAnswerFor(account: QuotaAccount): boolean {
  return standardQuotaAccount(account.provider).id === account.id;
}

/** The provider whose reset may refill what a quota stop ran out of, or undefined when none may. */
export function resetProviderAtStop(
  { provider, account }: QuotaStopEvent,
  session?: SessionSignInRef | null,
): ProviderId | undefined {
  if (!isProviderId(provider)) return undefined;
  const stopped = account ?? sessionQuotaAccount(session, provider);
  return resetsAnswerFor(stopped) ? provider : undefined;
}

/** The provider's state for the account signed in now; a different account starts unknown. */
function stateOf(provider: ProviderId): ProviderResets {
  const account = accountFingerprint(provider);
  const current = states.get(provider);
  if (current?.account === account) return current;
  const next: ProviderResets = {
    account,
    attempting: false,
    keptAttempts: new Map(),
    stopReads: new Map(),
  };
  states.set(provider, next);
  if (current?.known) emit();
  return next;
}

/** A provider's `resets` in the account usage snapshot; undefined while unknown or not applicable. */
export function usageResetsSnapshot(provider: ProviderId): AccountUsageResets | undefined {
  if (!readyCapability(provider)) return undefined;
  const known = stateOf(provider).known;
  if (!known) return undefined;
  const { available, resets, renewsAtEpochMs } = known.status;
  return {
    available,
    offers: available === 0 ? [] : resets.map(resetOffer),
    checkedAt: new Date(known.checkedAtEpochMs).toISOString(),
    ...(renewsAtEpochMs !== undefined && { renewsAt: new Date(renewsAtEpochMs).toISOString() }),
  };
}

function resetOffer({
  id,
  label,
  refills,
  left,
  expiresAtEpochMs,
  usable,
  note,
}: UsageReset): ResetOffer {
  return {
    id,
    label,
    refills,
    cost: { kind: "counted" },
    left,
    ...(expiresAtEpochMs !== undefined && { expiresAt: new Date(expiresAtEpochMs).toISOString() }),
    usable,
    ...(note !== undefined && { note }),
  };
}

/** Asks the provider for its status; one read in flight per provider, a failure keeps the last answer. */
export function readResetStatus(
  provider: ProviderId,
  input: { atLimit: boolean },
): Promise<ResetStatusRead> {
  const state = stateOf(provider);
  if (state.read) return state.read;
  const read = runStatusRead(provider, state, input).finally(() => {
    if (state.read === read) delete state.read;
  });
  state.read = read;
  return read;
}

async function runStatusRead(
  provider: ProviderId,
  state: ProviderResets,
  input: { atLimit: boolean },
): Promise<ResetStatusRead> {
  try {
    const capability = readyCapability(provider);
    if (!capability) return "skipped";
    const status = await capability.status(input);
    if (stateOf(provider) !== state) return "failed";
    recordStatus(state, status);
    return "read";
  } catch {
    if (stateOf(provider) === state) state.lastFailureAtEpochMs = nowFn();
    return "failed";
  }
}

function recordStatus(state: ProviderResets, status: UsageResetStatus | null): void {
  const before = JSON.stringify(state.known?.status ?? null);
  if (status === null) delete state.known;
  else state.known = { status, checkedAtEpochMs: nowFn() };
  if (JSON.stringify(status) !== before) emit();
}

/** The status read of an account usage refresh, under the same floor as the usage read. */
export async function refreshResetStatus(provider: ProviderId): Promise<void> {
  if (!capabilityOf(provider)) return;
  const { known, lastFailureAtEpochMs } = stateOf(provider);
  const now = nowFn();
  if (known && now - known.checkedAtEpochMs < QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS) return;
  if (
    lastFailureAtEpochMs !== undefined &&
    now - lastFailureAtEpochMs < QUOTA_FAILURE_RETRY_COOLDOWN_MS
  )
    return;
  await readResetStatus(provider, { atLimit: false });
}

/**
 * Starts the status read of a conversation's quota stop without waiting for it: once per
 * stop (provider and reset instant), again no sooner than ten minutes, never after three
 * failures in a row. A rate limit or a depleted balance is no limit a reset refills.
 */
export function readResetStatusAtStop(
  event: QuotaStopEvent,
  session?: SessionSignInRef | null,
): void {
  const { resetEpochMs, reason, meta } = event;
  if (reason === "rate_limited" || meta?.providerContext?.failure === "billing") return;
  const provider = resetProviderAtStop(event, session);
  if (provider === undefined || !capabilityOf(provider)) return;
  const { stopReads } = stateOf(provider);
  const key = String(resetEpochMs);
  const now = nowFn();
  const previous = stopReads.get(key);
  if (
    previous &&
    (previous.failures >= STOP_READ_FAILURE_LIMIT ||
      now - previous.atEpochMs < STOP_READ_INTERVAL_MS)
  )
    return;
  const stop: StopRead = { atEpochMs: now, failures: previous?.failures ?? 0 };
  stopReads.set(key, stop);
  void readResetStatus(provider, { atLimit: true }).then((read) => {
    if (read === "failed") stop.failures += 1;
    if (read === "read") stop.failures = 0;
  });
}

/**
 * Spends one reset, on the person's confirmation. The only path to a provider's reset
 * request: it reads the status first, performs only an offer still listed and usable, sends
 * one request and never retries it.
 */
export async function performReset(provider: ProviderId, id: string): Promise<UsageResetResult> {
  const state = stateOf(provider);
  if (state.attempting) return { outcome: "unavailable", message: RESET_IN_PROGRESS };
  state.attempting = true;
  try {
    const { outcome, message } = await attemptReset(provider, state, id);
    return { outcome, message: message || USAGE_RESET_MESSAGES[outcome] };
  } finally {
    state.attempting = false;
    emit();
  }
}

async function attemptReset(
  provider: ProviderId,
  state: ProviderResets,
  id: string,
): Promise<UsageResetResult> {
  const capability = capabilityOf(provider);
  const unavailable = { outcome: "unavailable", message: "" } as const;
  if (!capability) return unavailable;
  if ((await readResetStatus(provider, { atLimit: true })) !== "read") return unavailable;
  if (stateOf(provider) !== state) return unavailable;
  const offer = state.known?.status.resets.find((reset) => reset.id === id);
  if (!offer?.usable) return unavailable;
  const attempt = attemptKey(state, id);
  const result = await performOnce(capability, { id, attempt });
  if (result.outcome === "unconfirmed")
    state.keptAttempts.set(id, { attempt, untilEpochMs: nowFn() + UNCONFIRMED_ATTEMPT_KEPT_MS });
  else state.keptAttempts.delete(id);
  if (result.outcome === "reset") await afterRefill(provider);
  return result;
}

function attemptKey(state: ProviderResets, id: string): string {
  const kept = state.keptAttempts.get(id);
  if (kept && nowFn() < kept.untilEpochMs) return kept.attempt;
  return crypto.randomUUID();
}

async function performOnce(
  capability: UsageResetCapability,
  input: { id: string; attempt: string },
): Promise<UsageResetResult> {
  try {
    return await capability.perform(input);
  } catch {
    // A request that failed without an answer may still have gone through.
    return { outcome: "unconfirmed", message: "" };
  }
}

async function afterRefill(provider: ProviderId): Promise<void> {
  clearProviderQuotaObservations(provider);
  // The reset is spent; a failed usage read must not hide that from the person.
  await refreshProviderQuota(provider, { force: true }).catch(() => {});
}

export function setUsageResetsForTests(
  provider: ProviderId,
  capability: UsageResetCapability | null,
): void {
  if (capability === null) testCapabilities.delete(provider);
  else testCapabilities.set(provider, capability);
}

export function setUsageResetsNowForTests(now: (() => number) | null): void {
  nowFn = now ?? (() => Date.now());
}

export function resetUsageResetsForTests(): void {
  states.clear();
  testCapabilities.clear();
  nowFn = () => Date.now();
}
