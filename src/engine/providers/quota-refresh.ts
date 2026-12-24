import {
  type QuotaSubject,
  signInQuotaAccount,
  storedQuotaAccountIds,
  subjectQuotaAccount,
} from "@/engine/accounts/quota-account.ts";
import {
  isSessionSignInStop,
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
  STANDARD_SIGN_IN,
  signInAccount,
} from "@/engine/accounts/session-sign-in.ts";
import { USAGE_FETCH_TIMEOUT_MS } from "@/engine/providers/_shared/usage-fetch.ts";
import { signInHasPlanUsage } from "@/engine/providers/anthropic/lane.ts";
import {
  type AnthropicUsage,
  anthropicExtraReadsUsage,
  applyAnthropicUsageLimits,
  fetchAnthropicUsage,
} from "@/engine/providers/anthropic/usage.ts";
import {
  type AntigravityUsage,
  applyAntigravityQuotaWarning,
  fetchAntigravityUsage,
} from "@/engine/providers/antigravity/usage.ts";
import { codexLaneFacts, codexSignInLane } from "@/engine/providers/codex/lane.ts";
import {
  applyCodexQuotaWarning,
  type CodexUsage,
  fetchCodexUsage,
} from "@/engine/providers/codex/usage.ts";
import { type DeepseekBalance, fetchDeepseekBalance } from "@/engine/providers/deepseek/usage.ts";
import {
  applyKimiQuotaWarning,
  fetchKimiUsage,
  type KimiUsage,
} from "@/engine/providers/kimi/usage.ts";
import { applyMinimaxQuotaWarning, fetchMinimaxUsage } from "@/engine/providers/minimax/usage.ts";
import {
  applyOpenCodeGoQuotaWarning,
  fetchOpenCodeGoUsage,
} from "@/engine/providers/opencode-go/usage.ts";
import {
  deleteSharedQuotaRecord,
  readSharedQuotaRecord,
  writeSharedQuotaError,
  writeSharedQuotaRecord,
} from "@/engine/providers/quota-cache.ts";
import {
  antigravityBalance,
  codexBalance,
  deepseekBalance,
} from "@/engine/providers/usage-balance.ts";
import { applyXaiQuotaWarning, fetchXaiUsage } from "@/engine/providers/xai/usage.ts";
import { applyZaiQuotaWarning, fetchZaiUsage } from "@/engine/providers/zai/usage.ts";
import type { ProviderBalance } from "@/engine/session/usage/balance.ts";
import {
  applyProviderQuotaSnapshot,
  clearProviderQuotaObservations,
  retainQuotaObservations,
} from "@/engine/session/usage/limits.ts";
import type { PlanQuotaData } from "@/engine/session/usage/plan-quota.ts";
import { retainProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { QUOTA_REFRESH_COOLDOWN_MS } from "@/engine/session/usage/quota-warning.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";
import { credentialsSnapshot, subscribeCredentialChanges } from "@/kernel/storage/credentials.ts";
import { readExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

const ACCOUNT_CHANGED = "credentials changed during usage refresh";
const USAGE_READ_TIMED_OUT = "usage read timed out";
const USAGE_READ_CANCELLED = "usage read cancelled";

/** Failure cooldown is shorter than the success cooldown so a blip can recover sooner. */
export const QUOTA_FAILURE_RETRY_COOLDOWN_MS = 60_000;

/**
 * Tightest success window a user-initiated refresh (e.g. `r` in /usage) may
 * request: within it the last observation is served from cache instead of
 * hitting the provider's usage API, so refresh spam can never trip a rate
 * limit.
 */
export const QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS = 30_000;

export interface QuotaRefreshMeta {
  inFlight: boolean;
  lastReadSource: "network" | "cache" | "unsupported" | null;
  lastSuccessAtEpochMs: number | null;
  lastErrorAtEpochMs: number | null;
  lastError: string | null;
}

export type QuotaRefreshOutcome =
  | { ok: true; source: "network" | "cache"; data: unknown }
  | { ok: true; source: "unsupported"; data: null }
  | { ok: false; error: string };

type QuotaRefresher = {
  /** Reads the usage of the account `signIn` names, signing every request with it. */
  fetch: (signIn: SessionSignIn) => Promise<unknown>;
  apply: (data: unknown, account: QuotaAccount) => void;
  /** The money-like facts in a fetched payload, for a provider whose read reports any. */
  balance?: (data: unknown) => ProviderBalance | null;
  /** Whether a sign-in has usage to read; one that has none reads as unsupported, never as a failure. */
  readsUsage?: (signIn: SessionSignIn) => boolean;
};

/**
 * One account's usage reads. Its last payload is served on cooldown skips, so
 * every usage surface (panel tabs, companion snapshot) reads through the one
 * cooldown gate instead of fetching on its own.
 */
interface AccountReads {
  payload?: { data: unknown };
  lastReadSource: QuotaRefreshMeta["lastReadSource"];
  lastSuccessAtEpochMs: number | null;
  lastErrorAtEpochMs: number | null;
  lastError: string | null;
  inFlight?: Promise<QuotaRefreshOutcome>;
}

/** Dropping an account's record also disowns the read it has in flight. */
const readsByAccount = new Map<string, { provider: ProviderId; reads: AccountReads }>();
const testRefreshers = new Map<ProviderId, QuotaRefresher>();

let nowFn: () => number = () => Date.now();

// Only an account that no stored sign-in names any more is forgotten. Fetching usage
// can itself renew a near-expiry access token and save it, and treating that save as a
// change would throw away the very result the fetch produced, and the last-known-good
// display with it. An account's key is stable across token renewal by contract.
subscribeCredentialChanges((provider) => {
  const stored = storedQuotaAccountIds(provider);
  for (const [id, entry] of readsByAccount) {
    if (entry.provider === provider && !stored.has(id)) readsByAccount.delete(id);
  }
  retainQuotaObservations(provider, stored);
  retainProviderCooldowns(provider, stored);
});

const readListeners = new Set<() => void>();

/** Calls `listener` when an account's read settles: a balance or an error changes no quota observation. */
export function subscribeQuotaReads(listener: () => void): () => void {
  readListeners.add(listener);
  return () => {
    readListeners.delete(listener);
  };
}

function emitRead(): void {
  for (const listener of readListeners) listener();
}

function noReads(): AccountReads {
  return {
    lastReadSource: null,
    lastSuccessAtEpochMs: null,
    lastErrorAtEpochMs: null,
    lastError: null,
  };
}

function knownReads(subject: QuotaSubject): AccountReads | undefined {
  return readsByAccount.get(subjectQuotaAccount(subject).id)?.reads;
}

function readsOf({ provider, id }: QuotaAccount): AccountReads {
  const existing = readsByAccount.get(id);
  if (existing) return existing.reads;
  const reads = noReads();
  readsByAccount.set(id, { provider, reads });
  return reads;
}

/** Whether a read `signIn` started for `account` may still be filed under it. */
function stillNames(account: QuotaAccount, reads: AccountReads, signIn: SessionSignIn): boolean {
  if (readsByAccount.get(account.id)?.reads !== reads) return false;
  if (signIn.kind === "standard") {
    return signInQuotaAccount(account.provider, signIn).id === account.id;
  }
  const entry = readExtraSignIn(credentialsSnapshot(), account.provider, signIn.entry.id);
  return (
    entry !== null &&
    signInQuotaAccount(account.provider, { kind: "extra", entry }).id === account.id
  );
}

function readsUsage(refresher: QuotaRefresher, signIn: SessionSignIn): boolean {
  return refresher.readsUsage?.(signIn) ?? true;
}

/** Whether the sign-in the session uses on `provider` has usage to read at all. */
export function sessionReadsUsage(
  provider: ProviderId,
  session: SessionSignInRef | null | undefined,
): boolean {
  const refresher = resolveRefresher(provider);
  return refresher !== undefined && readsUsage(refresher, resolveSessionSignIn(session, provider));
}

export function cachedProviderUsage(subject: QuotaSubject): unknown {
  return knownReads(subject)?.payload?.data ?? null;
}

/** The balance in the last payload read for the account, or null when its read reports none. */
export function cachedProviderBalance(subject: QuotaSubject): ProviderBalance | null {
  const account = subjectQuotaAccount(subject);
  const payload = cachedProviderUsage(account);
  if (payload === null) return null;
  return resolveRefresher(account.provider)?.balance?.(payload) ?? null;
}

export function quotaRefreshMeta(subject: QuotaSubject): QuotaRefreshMeta {
  const { inFlight, lastReadSource, lastSuccessAtEpochMs, lastErrorAtEpochMs, lastError } =
    knownReads(subject) ?? noReads();
  return {
    inFlight: inFlight !== undefined,
    lastReadSource,
    lastSuccessAtEpochMs,
    lastErrorAtEpochMs,
    lastError,
  };
}

/**
 * Single-flight, cooldown-aware quota refresh of the account `signIn` names (the
 * standard one unless given): the ONLY path allowed to hit a provider's usage API.
 * A thrown fetch (including the shared 10s AbortSignal timeout) preserves
 * last-known-good quota state: no apply/clear runs on failure. `maxAgeMs` narrows
 * (or widens) this call's success window: a last success younger than it skips the
 * network and serves the cached payload; user-initiated refreshes must not pass
 * anything tighter than QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS.
 */
export async function refreshProviderQuota(
  provider: ProviderId,
  opts: { force?: boolean; maxAgeMs?: number; signIn?: SessionSignIn } = {},
): Promise<QuotaRefreshOutcome> {
  const { signIn = STANDARD_SIGN_IN } = opts;
  const account = signInQuotaAccount(provider, signIn);
  const reads = readsOf(account);
  const refresher = resolveRefresher(provider);
  if (!refresher || !readsUsage(refresher, signIn)) {
    reads.lastReadSource = "unsupported";
    return { ok: true, source: "unsupported", data: null };
  }
  if (reads.inFlight) return reads.inFlight;

  if (!opts.force) {
    const skip = cooldownSkip(
      account,
      Math.max(QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS, opts.maxAgeMs ?? QUOTA_REFRESH_COOLDOWN_MS),
    );
    if (skip) return skip;
  }

  const inFlight = runRefresh(account, reads, refresher, signIn).finally(() => {
    if (reads.inFlight === inFlight) delete reads.inFlight;
  });
  reads.inFlight = inFlight;
  return inFlight;
}

/**
 * The usage read a launch gate decides a quota refusal on, of the account that
 * answers for `session`: a success younger than QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS
 * already is that read, anything older is read again unless a read failed within
 * the failure cooldown, which leaves the cached state to decide on. A sign-in with
 * no usage to read is left alone, so the quota its own requests were refused for
 * stands. The gate waits for the read at most USAGE_FETCH_TIMEOUT_MS and no longer
 * than `signal` lasts; a read still pending then counts as failed for the gate,
 * which decides on the cached state.
 */
export async function confirmProviderQuota(
  provider: ProviderId,
  session?: SessionSignInRef | null,
  signal?: AbortSignal,
): Promise<QuotaRefreshOutcome> {
  let signIn: SessionSignIn;
  try {
    signIn = resolveSessionSignIn(session, provider);
  } catch (error) {
    // The launch itself stops on a sign-in that cannot be used, and says why.
    if (isSessionSignInStop(error)) return { ok: false, error: error.message };
    throw error;
  }
  const refresher = resolveRefresher(provider);
  if (!refresher || !readsUsage(refresher, signIn)) {
    return { ok: true, source: "unsupported", data: null };
  }
  const account = signInQuotaAccount(provider, signIn);
  const skip = cooldownSkip(account, QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS);
  if (skip) return skip;
  return awaitReadWithinBound(
    account,
    refreshProviderQuota(provider, { force: true, signIn }),
    signal,
  );
}

/**
 * A read the gate stopped waiting for. One that ran past the bound is noted as
 * failed, so the cached state it left behind is judged as unconfirmed; one the
 * launch's cancellation cut short says nothing about the provider.
 */
async function awaitReadWithinBound(
  account: QuotaAccount,
  read: Promise<QuotaRefreshOutcome>,
  signal: AbortSignal | undefined,
): Promise<QuotaRefreshOutcome> {
  const waited = Promise.withResolvers<QuotaRefreshOutcome>();
  const timer = setTimeout(() => {
    const reads = readsOf(account);
    reads.lastErrorAtEpochMs = nowFn();
    reads.lastError = USAGE_READ_TIMED_OUT;
    waited.resolve({ ok: false, error: USAGE_READ_TIMED_OUT });
  }, USAGE_FETCH_TIMEOUT_MS);
  const onAbort = (): void => waited.resolve({ ok: false, error: USAGE_READ_CANCELLED });
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  read.then(waited.resolve, (err: unknown) =>
    waited.resolve({ ok: false, error: errorMessage(err) }),
  );
  try {
    return await waited.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** When the account's latest usage read failed, or null when it succeeded or never ran. */
export function lastFailedQuotaReadAt(subject: QuotaSubject): number | null {
  return knownReads(subject)?.lastErrorAtEpochMs ?? null;
}

/**
 * Refresh-through-cache read of a provider's usage payload for display
 * surfaces (/usage tabs, companion snapshot): runs the shared cooldown-gated
 * refresh and returns the — possibly cached — payload, throwing on a failed
 * fetch so callers can render an error state. A cooldown skip that predates
 * any cached payload rethrows the last fetch error.
 */
export async function providerUsagePayload<T>(
  provider: ProviderId,
  opts: { maxAgeMs?: number; signIn?: SessionSignIn } = {},
): Promise<T | null> {
  const outcome = await refreshProviderQuota(provider, opts);
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.data as T | null;
}

export function setQuotaRefresherForTests(
  provider: ProviderId,
  refresher: QuotaRefresher | null,
): void {
  if (refresher === null) testRefreshers.delete(provider);
  else testRefreshers.set(provider, refresher);
}

export function resetQuotaRefreshMetaForTests(): void {
  readsByAccount.clear();
  nowFn = () => Date.now();
}

/** Test-only clock seam for cooldown assertions without real sleeps. */
export function setQuotaRefreshNowForTests(now: (() => number) | null): void {
  nowFn = now ?? (() => Date.now());
}

/** Adopts a newer read of the account another process shared; an account with no identity shares none. */
export function syncSharedProviderQuota(subject: QuotaSubject): void {
  const account = subjectQuotaAccount(subject);
  const { provider, identity } = account;
  const refresher = resolveRefresher(provider);
  if (!refresher || !identity) return;
  const shared = readSharedQuotaRecord(provider, identity);
  if (shared?.accountFingerprint !== identity) return;
  const reads = readsOf(account);
  const successAt = shared.lastSuccessAtEpochMs;
  if (successAt !== null && successAt > (reads.lastSuccessAtEpochMs ?? -Infinity)) {
    reads.lastSuccessAtEpochMs = successAt;
    reads.payload = { data: shared.data };
    if ((reads.lastErrorAtEpochMs ?? -Infinity) <= successAt) {
      reads.lastErrorAtEpochMs = null;
      reads.lastError = null;
    }
    applyProviderQuotaSnapshot(account, successAt, () => refresher.apply(shared.data, account));
    emitRead();
  }
  if (
    shared.lastErrorAtEpochMs !== null &&
    shared.lastErrorAtEpochMs >
      Math.max(reads.lastSuccessAtEpochMs ?? -Infinity, reads.lastErrorAtEpochMs ?? -Infinity)
  ) {
    reads.lastErrorAtEpochMs = shared.lastErrorAtEpochMs;
    reads.lastError = shared.lastError;
  }
}

function cooldownSkip(account: QuotaAccount, successWindowMs: number): QuotaRefreshOutcome | null {
  syncSharedProviderQuota(account);
  const reads = readsOf(account);
  const now = nowFn();
  if (reads.lastSuccessAtEpochMs !== null && now - reads.lastSuccessAtEpochMs < successWindowMs) {
    return cachedOutcome(reads);
  }
  if (
    reads.lastErrorAtEpochMs !== null &&
    now - reads.lastErrorAtEpochMs < QUOTA_FAILURE_RETRY_COOLDOWN_MS
  ) {
    return reads.payload
      ? cachedOutcome(reads)
      : { ok: false, error: reads.lastError ?? "usage temporarily unavailable" };
  }
  return null;
}

function cachedOutcome(reads: AccountReads): QuotaRefreshOutcome {
  reads.lastReadSource = "cache";
  return { ok: true, source: "cache", data: reads.payload?.data ?? null };
}

async function runRefresh(
  account: QuotaAccount,
  reads: AccountReads,
  refresher: QuotaRefresher,
  signIn: SessionSignIn,
): Promise<QuotaRefreshOutcome> {
  // A reply can outlive its sign-in; one no longer stored is not asked about.
  if (!stillNames(account, reads, signIn)) return { ok: false, error: ACCOUNT_CHANGED };
  const { provider, identity } = account;
  try {
    const data = await refresher.fetch(signIn);
    if (!stillNames(account, reads, signIn)) return { ok: false, error: ACCOUNT_CHANGED };
    const readAtEpochMs = nowFn();
    reads.lastSuccessAtEpochMs = readAtEpochMs;
    reads.lastErrorAtEpochMs = null;
    reads.lastError = null;
    reads.payload = { data };
    if (identity) {
      writeSharedQuotaRecord(provider, {
        accountFingerprint: identity,
        lastSuccessAtEpochMs: readAtEpochMs,
        lastErrorAtEpochMs: null,
        lastError: null,
        data,
      });
    }
    applyProviderQuotaSnapshot(account, readAtEpochMs, () => refresher.apply(data, account));
    reads.lastReadSource = "network";
    emitRead();
    return { ok: true, source: "network", data };
  } catch (err) {
    if (!stillNames(account, reads, signIn)) return { ok: false, error: ACCOUNT_CHANGED };
    const message = errorMessage(err);
    const failedAtEpochMs = nowFn();
    reads.lastErrorAtEpochMs = failedAtEpochMs;
    reads.lastError = message;
    if (identity) writeSharedQuotaError(provider, identity, failedAtEpochMs, message);
    emitRead();
    // Do not apply/clear: last-known-good display data survives transient failures.
    return { ok: false, error: message };
  }
}

/** Forgets everything read and observed for one account, here and in the shared cache. */
export function invalidateProviderQuota(subject: QuotaSubject): void {
  const account = subjectQuotaAccount(subject);
  if (account.identity) deleteSharedQuotaRecord(account.provider, account.identity);
  readsByAccount.delete(account.id);
  clearProviderQuotaObservations(account);
}

function resolveRefresher(provider: ProviderId): QuotaRefresher | undefined {
  const override = testRefreshers.get(provider);
  if (override) return override;
  return builtinRefresher(provider);
}

// Built as call-time wrappers so circular imports from kimi/antigravity refresh
// wrappers resolve after every module has finished evaluating.
function builtinRefresher(provider: ProviderId): QuotaRefresher | undefined {
  switch (provider) {
    case "anthropic":
      return {
        fetch: fetchAnthropicUsage,
        apply: (data, account) => applyAnthropicUsageLimits(data as AnthropicUsage | null, account),
        readsUsage: (signIn) =>
          signIn.kind === "extra"
            ? anthropicExtraReadsUsage(signIn)
            : signInHasPlanUsage(credentialsSnapshot()),
      };
    case "codex":
      return {
        fetch: fetchCodexUsage,
        apply: (data, account) => applyCodexQuotaWarning(data as CodexUsage | null, account),
        balance: (data) => codexBalance(data as CodexUsage),
        readsUsage: (signIn) => codexLaneFacts(codexSignInLane(signIn)).chatgptAccount,
      };
    case "deepseek":
      return {
        fetch: fetchDeepseekBalance,
        apply: (_data) => {},
        balance: (data) => deepseekBalance(data as DeepseekBalance),
      };
    case "zai":
      return {
        fetch: fetchZaiUsage,
        apply: (data, account) => applyZaiQuotaWarning(data as PlanQuotaData | null, account),
      };
    case "minimax":
      return {
        fetch: fetchMinimaxUsage,
        apply: (data, account) => applyMinimaxQuotaWarning(data as PlanQuotaData | null, account),
      };
    case "opencode-go":
      return {
        fetch: fetchOpenCodeGoUsage,
        apply: (data, account) =>
          applyOpenCodeGoQuotaWarning(data as PlanQuotaData | null, account),
      };
    case "xai":
      return {
        fetch: fetchXaiUsage,
        apply: (data, account) => applyXaiQuotaWarning(data as PlanQuotaData | null, account),
        // Billing is read as the account the sign-in's identity token names.
        readsUsage: (signIn) => Boolean(signInAccount("xai", signIn)),
      };
    case "kimi":
      return {
        fetch: fetchKimiUsage,
        apply: (data, account) => applyKimiQuotaWarning(data as KimiUsage | null, account),
      };
    case "antigravity":
      return {
        // Its one stored sign-in is the standard one, so no sign-in is passed on.
        fetch: () => fetchAntigravityUsage(),
        apply: (data, account) =>
          applyAntigravityQuotaWarning(data as AntigravityUsage | null, account),
        balance: (data) => antigravityBalance(data as AntigravityUsage),
      };
    default:
      return undefined;
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) return err.message;
  return String(err);
}
