import {
  type QuotaSubject,
  sessionQuotaAccount,
  subjectQuotaAccount,
} from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { formatQuotaWarningMessage } from "@/engine/session/usage/format.ts";
import {
  isRoutingUsageExpired,
  normalizeEpochMs,
  normalizeRoutingUsageInput,
  normalizeUtilizationPct,
  type RoutingUsageInput,
  routingUsageFromUsageLimits,
} from "@/engine/session/usage/routing-usage-normalize.ts";
import {
  modelScopeApplicability,
  scopeWarnsForAllocations,
} from "@/engine/session/usage/scope-applicability.ts";
import {
  QUOTA_BLOCK_PCT,
  QUOTA_BLOCK_RATIO,
  QUOTA_WARN_RATIO,
} from "@/engine/session/usage/thresholds.ts";
import {
  type ProviderAllocation,
  QUOTA_STATUSES,
  type QuotaStatus,
  type RateLimitWindow,
  type RawUtilization,
  ROUTING_BALANCE_STATUSES,
  ROUTING_TRACKING_STATUSES,
  type RoutingBalanceStatus,
  type RoutingTrackingStatus,
  type RoutingUsageSnapshot,
  type RoutingUsageState,
  registerUsageLimitsProvider,
  type ScopeApplicability,
  type ScopedQuotaEntry,
  type UsageLimitSnapshot,
  type UsageLimitState,
  type UsageWarning,
  type WindowUtilizationReading,
} from "@/kernel/channels/usage-limits.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";

export type {
  ProviderAllocation,
  QuotaStatus,
  RateLimitWindow,
  RawUtilization,
  RoutingBalanceStatus,
  RoutingTrackingStatus,
  RoutingUsageSnapshot,
  RoutingUsageState,
  ScopeApplicability,
  ScopedQuotaEntry,
  UsageLimitSnapshot,
  UsageLimitState,
  UsageWarning,
  WindowUtilizationReading,
};

export { QUOTA_STATUSES, ROUTING_BALANCE_STATUSES, ROUTING_TRACKING_STATUSES };

const WARNING_THRESHOLD = QUOTA_WARN_RATIO;
const SWEEP_INTERVAL_MS = 30_000;

/** Scope key used by every provider-only compatibility API (setRoutingUsage, setExtraUsageWarning, ...). */
const GLOBAL_SCOPE_KEY = "global";

type ScopeMap = Record<string, ScopedQuotaEntry>;

/**
 * Everything observed for one account. `scopes` is the single SoT for both
 * quota warnings and routing eligibility: every single-scope API below
 * (setExtraUsageWarning, setRoutingUsage, setProviderQuotaObservation) is a
 * compatibility shim that reads/writes its "global" scope, while the plural
 * quota-warning API (applyScopedQuotaWarnings) replaces the whole scope map
 * atomically.
 */
interface AccountQuota {
  readonly provider: ProviderId;
  scopes: ScopeMap;
  /** Anthropic's own window readings and limit state, as its headers and usage read report them. */
  raw: RawUtilization;
  limits: UsageLimitState;
  limitsObserved: boolean;
  /** When the snapshot being applied was read; set only while it is applied. */
  snapshotReadAtEpochMs?: number | undefined;
}

const quotaByAccount = new Map<string, AccountQuota>();

function unobservedQuota(provider: ProviderId): AccountQuota {
  return { provider, scopes: {}, raw: {}, limits: defaultLimits(), limitsObserved: false };
}

/** What is known of an account, for a reader: an unobserved account is not stored by asking. */
function quotaOf(account: QuotaAccount): AccountQuota {
  return quotaByAccount.get(account.id) ?? unobservedQuota(account.provider);
}

function sessionQuota(
  provider: ProviderId,
  session: SessionSignInRef | null | undefined,
): AccountQuota {
  return quotaOf(sessionQuotaAccount(session, provider));
}

/** The record a writer changes. */
function quotaFor(subject: QuotaSubject): AccountQuota {
  const account = subjectQuotaAccount(subject);
  const existing = quotaByAccount.get(account.id);
  if (existing) return existing;
  const created = unobservedQuota(account.provider);
  quotaByAccount.set(account.id, created);
  return created;
}

function observedProviders(): ProviderId[] {
  return [...new Set([...quotaByAccount.values()].map(({ provider }) => provider))];
}

export function applyProviderQuotaSnapshot(
  subject: QuotaSubject,
  observedAtEpochMs: number,
  apply: () => void,
): boolean {
  const quota = quotaFor(subject);
  const latest = Math.max(
    ...Object.values(quota.scopes).map((entry) => entry.routing?.observedAtEpochMs ?? -Infinity),
  );
  if (latest > observedAtEpochMs) return false;
  const previous = quota.snapshotReadAtEpochMs;
  quota.snapshotReadAtEpochMs = observedAtEpochMs;
  try {
    apply();
  } finally {
    quota.snapshotReadAtEpochMs = previous;
  }
  return true;
}

const listeners = new Set<() => void>();
let sweepTimer: ReturnType<typeof setInterval> | undefined;

/**
 * The (provider, model) routes the session is actually allocating right now:
 * the main conversation's active route plus the routes of currently-running
 * delegated agents / workflow stages. Passive (auto-shown) warnings are scoped
 * to this set so quota state observed for an idle provider (e.g. by opening a
 * /usage tab or the companion's full-roster poll) never surfaces on its own —
 * and, within an allocated provider, a family/model scope's warning surfaces
 * only while a matching model is allocated. Full-roster surfaces the user
 * explicitly opens read warningForProvider directly and stay unscoped. Null
 * (no source registered) keeps the legacy unscoped behavior.
 */
export type ProviderAllocationsSource = () => Iterable<ProviderAllocation>;
let providerAllocationsSource: ProviderAllocationsSource | null = null;

export function setProviderAllocationsSource(source: ProviderAllocationsSource | null): void {
  providerAllocationsSource = source;
}

function currentAllocations(): readonly ProviderAllocation[] | null {
  return providerAllocationsSource === null ? null : [...providerAllocationsSource()];
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function emit(): void {
  for (const fn of listeners) fn();
}

/** True when a scope's routing (and therefore its warning) is still live. Scopes with no routing never expire. */
function isScopeLive(entry: ScopedQuotaEntry, atEpochMs = Date.now()): boolean {
  if (entry.routing === null) return true;
  return !isRoutingUsageExpired(entry.routing, atEpochMs);
}

/**
 * Delete expired scopes (routing + warning together) once, then emit at most once.
 * Returns true iff anything was removed.
 */
export function sweepExpiredRoutingUsage(atEpochMs = Date.now()): boolean {
  let removed = false;
  for (const { scopes } of quotaByAccount.values()) {
    for (const key of Object.keys(scopes)) {
      const entry = scopes[key];
      if (entry === undefined || entry.routing === null) continue;
      if (!isRoutingUsageExpired(entry.routing, atEpochMs)) continue;
      delete scopes[key];
      removed = true;
    }
  }
  if (removed) emit();
  return removed;
}

/** Arm the process-local sweep timer (idempotent). First write starts it. */
export function ensureUsageSweepTimer(): void {
  if (sweepTimer !== undefined) return;
  sweepTimer = setInterval(() => {
    sweepExpiredRoutingUsage();
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

/** Test-only: stop the sweep timer so it does not leak across cases. */
export function stopUsageSweepTimerForTests(): void {
  if (sweepTimer === undefined) return;
  clearInterval(sweepTimer);
  sweepTimer = undefined;
}

export function getRawUtilization(session?: SessionSignInRef | null): RawUtilization {
  return sessionQuota("anthropic", session).raw;
}

const RAW_WINDOW_BLOCK_RATIO = QUOTA_BLOCK_RATIO;

// True when a specific usage window is at/over its block threshold and has not
// yet reset. Used to gate a single scoped window without treating it as an
// account-wide limit. Retained for compatibility; providerRouteability now
// derives the same gate generically from the provider+scope SoT.
export function isRawWindowExhausted(window: RateLimitWindow, atEpochMs = Date.now()): boolean {
  const entry = getRawUtilization()[window];
  if (!entry) return false;
  if (entry.resetsAt * 1000 <= atEpochMs) return false;
  return entry.utilization >= RAW_WINDOW_BLOCK_RATIO;
}

export function getCurrentLimits(session?: SessionSignInRef | null): UsageLimitState {
  return sessionQuota("anthropic", session).limits;
}

export function getUsageLimitSnapshot(session?: SessionSignInRef | null): UsageLimitSnapshot {
  const { raw, limits } = sessionQuota("anthropic", session);
  return {
    raw: { ...raw },
    limits: { ...limits },
    warning: getCurrentWarning(session),
    routing: getRoutingUsageSnapshot(session),
  };
}

/**
 * A complete Anthropic usage write replaces the raw readings and scopes.
 * It writes an Anthropic "global" compatibility scope. When
 * `raw.seven_day_fable` is present it also (re)writes the Fable family scope
 * generically, so a raw-only caller still gates just the Fable model. A
 * fetched Anthropic usage observation (applyAnthropicUsageLimits) replaces
 * this with the full per-window/family scope breakdown afterward.
 */
export function setUsageLimits(
  nextRaw: RawUtilization,
  nextLimits: UsageLimitState,
  options: { emit?: boolean; account?: QuotaAccount } = {},
): void {
  ensureUsageSweepTimer();
  const quota = quotaFor(options.account ?? "anthropic");
  const observedAtEpochMs = quota.snapshotReadAtEpochMs ?? Date.now();
  quota.limitsObserved = true;
  quota.raw = nextRaw;
  quota.scopes = {};
  writeAnthropicStatus(
    quota,
    nextLimits,
    routingUsageFromUsageLimits(nextLimits, observedAtEpochMs),
  );

  const fableWindow = nextRaw.seven_day_fable;
  if (fableWindow) {
    putScope(quota, {
      scopeKey: "seven_day_fable",
      displayLabel: "Anthropic Fable limit",
      applicability: { type: "family", id: "fable" },
      warning: null,
      routing: routingFromRawWindow(fableWindow, observedAtEpochMs),
    });
  }

  if (options.emit !== false) emit();
}

function writeAnthropicStatus(
  quota: AccountQuota,
  state: UsageLimitState,
  routing: RoutingUsageState | null,
): void {
  quota.limits = state;
  putScope(quota, {
    scopeKey: GLOBAL_SCOPE_KEY,
    displayLabel: "Anthropic usage limit",
    applicability: { type: "global" },
    warning: limitWarning(quota),
    routing,
  });
}

/** Response headers describe individual windows, not a full account snapshot. */
export function mergeAnthropicUsageHeaders(
  readings: RawUtilization,
  status: UsageLimitState,
  subject: QuotaSubject = "anthropic",
): void {
  ensureUsageSweepTimer();
  const now = Date.now();
  const quota = quotaFor(subject);
  const { scopes } = quota;
  quota.limitsObserved = true;
  const raw: RawUtilization = Object.fromEntries(
    Object.entries(quota.raw).filter(([, entry]) => entry.resetsAt * 1000 > now),
  );
  quota.raw = raw;
  if (readings.overage) raw.overage = readings.overage;
  for (const window of ["five_hour", "seven_day"] as const) {
    const reading = readings[window];
    if (!reading) continue;
    const previous = scopes[window];
    if (previous?.routing && isScopeLive(previous, now) && isRoutingStateBlocking(previous.routing))
      continue;
    raw[window] = reading;
    putScope(quota, {
      scopeKey: window,
      displayLabel: previous?.displayLabel ?? "Anthropic usage limit",
      applicability: { type: "global" },
      warning: null,
      routing: routingFromRawWindow(reading, now),
    });
  }

  // Only complete window readings can establish tracking, not a warning threshold.
  const routing = routingUsageFromUsageLimits({ ...status, utilization: undefined }, now);
  if (canReplaceHeaderStatus(quota, routing, now)) {
    writeAnthropicStatus(quota, status, routing);
  }
  emit();
}

/** A partial response cannot shorten a refusal or clear active extra usage. */
function canReplaceHeaderStatus(
  { scopes, limits }: AccountQuota,
  next: RoutingUsageState | null,
  now: number,
): boolean {
  const prior = scopes[GLOBAL_SCOPE_KEY];
  if (!prior?.routing || !isScopeLive(prior, now)) return true;
  if (next && isRoutingUsageExpired(next, now)) return false;
  const rejection = next?.balanceStatus === "exhausted";
  if (!isRoutingStateBlocking(prior.routing)) return !limits.isOverageActive || rejection;
  if (!rejection) return false;
  return (next.resetsAtEpochMs ?? Infinity) >= (prior.routing.resetsAtEpochMs ?? 0);
}

export function clearUsageLimits(): void {
  quotaByAccount.delete(subjectQuotaAccount("anthropic").id);
  emit();
}

/** Clear one account's complete quota observation; every other account keeps its own. */
export function clearProviderQuotaObservations(subject: QuotaSubject): void {
  if (quotaByAccount.delete(subjectQuotaAccount(subject).id)) emit();
}

/** Forget the accounts of `provider` that no stored sign-in names any more. */
export function retainQuotaObservations(
  provider: ProviderId,
  storedAccountIds: ReadonlySet<string>,
): void {
  let dropped = false;
  for (const [id, quota] of quotaByAccount) {
    if (quota.provider !== provider || storedAccountIds.has(id)) continue;
    quotaByAccount.delete(id);
    dropped = true;
  }
  if (dropped) emit();
}

export function hasObservedUsageLimits(session?: SessionSignInRef | null): boolean {
  return sessionQuota("anthropic", session).limitsObserved;
}

/**
 * Compatibility warning setter. A non-null `next` targets the "global" scope
 * only. `next === null` means "this provider has no extra warning anymore" —
 * since a provider may now carry several scopes (created by
 * applyQuotaWarning's per-window legacy split or applyScopedQuotaWarnings),
 * clearing means wiping the warning half of EVERY scope, mirroring
 * clearRoutingUsage(provider)'s symmetric routing-half clear. This keeps the
 * common `setExtraUsageWarning(provider, null)` test/afterEach idiom a full
 * "this provider has nothing to report" reset regardless of scope count.
 */
export function setExtraUsageWarning(subject: QuotaSubject, next: UsageWarning | null): void {
  const quota = quotaFor(subject);
  if (next === null) {
    if (clearWarningScopes(quota)) emit();
    return;
  }
  if (writeScopeWarning(quota, GLOBAL_SCOPE_KEY, next)) emit();
}

function clearWarningScopes({ scopes }: AccountQuota): boolean {
  let changed = false;
  for (const key of Object.keys(scopes)) {
    const entry = scopes[key];
    if (entry === undefined || entry.warning === null) continue;
    changed = true;
    if (entry.routing === null) delete scopes[key];
    else scopes[key] = { ...entry, warning: null };
  }
  return changed;
}

export interface ProviderQuotaObservation {
  warning: UsageWarning | null;
  /** Routing-state target; defaults to the warning's account. */
  routingSubject?: QuotaSubject | undefined;
  /** Null clears the routing entry (nothing observed for this refresh). */
  routing: RoutingUsageInput | RoutingUsageState | null;
}

/**
 * Atomic per-account quota observation: one fetch writes the warning and the
 * routing (eligibility) state together and emits at most once, so the /usage
 * bars, the statusline warning, and routing eligibility can never observe half
 * of a refresh. Legacy single-scope compatibility API: targets each side's
 * "global" scope.
 */
export function setProviderQuotaObservation(
  subject: QuotaSubject,
  observation: ProviderQuotaObservation,
): void {
  ensureUsageSweepTimer();
  const warningChanged = writeScopeWarning(
    quotaFor(subject),
    GLOBAL_SCOPE_KEY,
    observation.warning,
  );
  const routingChanged = writeScopeRouting(
    quotaFor(observation.routingSubject ?? subject),
    GLOBAL_SCOPE_KEY,
    observation.routing,
  );
  if (warningChanged || routingChanged) emit();
}

/**
 * Atomically replace an account's COMPLETE scope map (every scope not
 * present in `observations` is dropped) and emit at most once. This is the
 * write path for the plural quota-warning API (applyScopedQuotaWarnings) and
 * for providers whose fetched usage carries several concurrently-live
 * windows/families (Anthropic, Codex, Antigravity).
 */
export function replaceProviderQuotaObservations(
  subject: QuotaSubject,
  observations: readonly ProviderScopeObservation[],
): void {
  ensureUsageSweepTimer();
  const quota = quotaFor(subject);
  const hadPrevious = Object.keys(quota.scopes).length > 0;
  const nextMap: ScopeMap = {};
  for (const obs of observations) {
    nextMap[obs.scopeKey] = {
      scopeKey: obs.scopeKey,
      displayLabel: obs.displayLabel,
      applicability: obs.applicability,
      warning: obs.warning,
      // A full replacement is a complete current observation. Never inherit a
      // prior reset/utilization into a newly reported scope with missing data.
      routing: normalizeAccountRoutingUsage(quota, obs.routing, null),
    };
  }
  quota.scopes = nextMap;
  if (hadPrevious || observations.length > 0) emit();
}

export interface ProviderScopeObservation {
  scopeKey: string;
  displayLabel: string;
  applicability: ScopeApplicability;
  warning: UsageWarning | null;
  routing: RoutingUsageInput | RoutingUsageState | null;
}

/**
 * `warningForProvider` and `worstProviderWarning` derive only from live
 * scoped entries (a scope whose routing has expired contributes neither
 * warning nor routing) — Anthropic is no longer special-cased here; its
 * warning is computed once at write time (setUsageLimits / the fetched
 * replacement) and stored like any other provider's scope.
 */
export function warningForProvider(
  provider: ProviderId,
  session?: SessionSignInRef | null,
): UsageWarning | null {
  return worstLiveWarningEntryForProvider(provider, null, Date.now(), session)?.warning ?? null;
}

function worstLiveWarningEntryForProvider(
  provider: ProviderId,
  allocations: readonly ProviderAllocation[] | null = null,
  atEpochMs = Date.now(),
  session?: SessionSignInRef | null,
): ScopedQuotaEntry | null {
  const { scopes } = sessionQuota(provider, session);
  let worst: ScopedQuotaEntry | null = null;
  for (const entry of Object.values(scopes)) {
    if (entry === undefined || entry.warning === null) continue;
    if (!isScopeLive(entry, atEpochMs)) continue;
    if (
      allocations !== null &&
      !scopeWarnsForAllocations(provider, entry.applicability, allocations)
    ) {
      continue;
    }
    worst = worst === null ? entry : worseWarningEntry(worst, entry);
  }
  return worst;
}

function worseWarningEntry(left: ScopedQuotaEntry, right: ScopedQuotaEntry): ScopedQuotaEntry {
  if (left.warning?.severity !== right.warning?.severity) {
    return right.warning?.severity === "error" ? right : left;
  }
  return (right.routing?.utilizationPct ?? -1) > (left.routing?.utilizationPct ?? -1)
    ? right
    : left;
}

/**
 * The single most severe live warning across the (provider, model) routes the
 * session is actually allocating (error beats warning). When an allocations
 * source is registered, only the main session's active route and the routes of
 * running delegated agents/workflow stages are considered — quota observed for
 * an idle provider never surfaces passively, and a family/model scope's
 * warning surfaces only while a matching model is allocated (provider-wide
 * scopes reach every allocated model of that provider). Without a source
 * (headless, tests), every observed provider and scope is considered.
 */
export function worstProviderWarning(session?: SessionSignInRef | null): UsageWarning | null {
  const allocations = currentAllocations();
  const atEpochMs = Date.now();
  let worst: ScopedQuotaEntry | null = null;
  for (const provider of observedProviders()) {
    if (allocations !== null && !allocations.some((route) => route.provider === provider)) continue;
    const entry = worstLiveWarningEntryForProvider(provider, allocations, atEpochMs, session);
    if (entry !== null) worst = worst === null ? entry : worseWarningEntry(worst, entry);
  }
  return worst?.warning ?? null;
}

export function getCurrentWarning(session?: SessionSignInRef | null): UsageWarning | null {
  return limitWarning(sessionQuota("anthropic", session));
}

function limitWarning({ raw, limits }: AccountQuota): UsageWarning | null {
  // limits reset fields are unix seconds. Suppress stale header observations
  // until a fresh response rewrites the compatibility scope.
  const usingOverage = limits.isOverageActive;
  const window = usingOverage ? "overage" : (limits.rateLimitType ?? "unknown");
  const resetsAt = usingOverage ? limits.overageResetsAt : limits.resetsAt;
  if (resetsAt !== undefined && resetsAt * 1000 <= Date.now()) return null;

  const rawUtilization = window === "unknown" ? undefined : raw[window]?.utilization;
  const utilizationPct =
    normalizeUtilizationPct(limits.utilization ?? rawUtilization) ??
    (limits.status === "rejected" || limits.overageStatus === "rejected"
      ? QUOTA_BLOCK_RATIO * 100
      : normalizeUtilizationPct(limits.surpassedThreshold));

  const severity =
    !usingOverage && limits.status === "rejected"
      ? "error"
      : usingOverage && limits.overageStatus === "rejected"
        ? "error"
        : (usingOverage && limits.overageStatus === "allowed_warning") ||
            (!usingOverage &&
              limits.status === "allowed_warning" &&
              (utilizationPct === undefined || utilizationPct >= WARNING_THRESHOLD * 100))
          ? "warning"
          : null;
  if (severity === null || utilizationPct === undefined) return null;
  return {
    message: formatQuotaWarningMessage("anthropic", utilizationPct, window, resetsAt ?? null),
    severity,
  };
}

/** Legacy provider-wide getter: derives the worst live scoped routing state (blocking/exhausted first, then highest utilization). */
export function getRoutingUsage(
  provider: ProviderId,
  session?: SessionSignInRef | null,
): RoutingUsageState | null {
  return worstLiveRoutingForProvider(provider, Date.now(), session);
}

function worstLiveRoutingForProvider(
  provider: ProviderId,
  atEpochMs = Date.now(),
  session?: SessionSignInRef | null,
): RoutingUsageState | null {
  const { scopes } = sessionQuota(provider, session);
  let best: RoutingUsageState | null = null;
  for (const entry of Object.values(scopes)) {
    if (entry === undefined || entry.routing === null) continue;
    if (isRoutingUsageExpired(entry.routing, atEpochMs)) continue;
    best = best === null ? entry.routing : worseRoutingState(best, entry.routing);
  }
  return best === null ? null : { ...best };
}

/** True when a routing state is at/over the block gate: exhausted balance, or a tracked/partial window >= 100% raw. */
export function isRoutingStateBlocking(state: RoutingUsageState): boolean {
  if (state.balanceStatus === "exhausted") return true;
  if (state.balanceStatus === "available") return false;
  if (state.utilizationPct === undefined) return false;
  if (state.trackingStatus !== "tracked" && state.trackingStatus !== "partial") return false;
  return state.utilizationPct >= QUOTA_BLOCK_PCT;
}

export function worseRoutingState(a: RoutingUsageState, b: RoutingUsageState): RoutingUsageState {
  const aBlocking = isRoutingStateBlocking(a);
  const bBlocking = isRoutingStateBlocking(b);
  if (aBlocking !== bBlocking) return aBlocking ? a : b;
  const aUtil = a.utilizationPct ?? -1;
  const bUtil = b.utilizationPct ?? -1;
  return aUtil >= bUtil ? a : b;
}

export function getRoutingUsageSnapshot(session?: SessionSignInRef | null): RoutingUsageSnapshot {
  const byProvider: Partial<Record<ProviderId, RoutingUsageState>> = {};
  const byProviderScope: Partial<Record<ProviderId, Record<string, ScopedQuotaEntry>>> = {};
  const atEpochMs = Date.now();
  for (const provider of observedProviders()) {
    const { scopes } = sessionQuota(provider, session);
    const worst = worstLiveRoutingForProvider(provider, atEpochMs, session);
    if (worst !== null) byProvider[provider] = worst;
    const liveScopes: Record<string, ScopedQuotaEntry> = {};
    let any = false;
    for (const [key, entry] of Object.entries(scopes)) {
      if (entry === undefined || !isScopeLive(entry, atEpochMs)) continue;
      liveScopes[key] = deepCopyScopeEntry(entry);
      any = true;
    }
    if (any) byProviderScope[provider] = liveScopes;
  }
  return { byProvider, byProviderScope };
}

/**
 * Scoped getter suitable for routeability: every LIVE scope entry stored for
 * `provider` (global + every family/model/informational scope), deep-copied.
 * Callers (providerRouteability) filter this down to the scopes applicable to
 * a given model themselves.
 */
export function getProviderScopeEntries(
  provider: ProviderId,
  session?: SessionSignInRef | null,
): ScopedQuotaEntry[] {
  const { scopes } = sessionQuota(provider, session);
  const atEpochMs = Date.now();
  const out: ScopedQuotaEntry[] = [];
  for (const entry of Object.values(scopes)) {
    if (entry === undefined || !isScopeLive(entry, atEpochMs)) continue;
    out.push(deepCopyScopeEntry(entry));
  }
  return out;
}

function deepCopyScopeEntry(entry: ScopedQuotaEntry): ScopedQuotaEntry {
  return {
    scopeKey: entry.scopeKey,
    displayLabel: entry.displayLabel,
    applicability: { ...entry.applicability },
    warning: entry.warning ? { ...entry.warning } : null,
    routing: entry.routing ? { ...entry.routing } : null,
  };
}

const SERVER_REFUSAL_SCOPE_PREFIX = "server-refusal:";

/** Whether a scope holds a quota refusal a model request received from the server. */
export function isServerRefusalScope(scopeKey: string): boolean {
  return scopeKey.startsWith(SERVER_REFUSAL_SCOPE_PREFIX);
}

/**
 * Keeps the quota refusal a model request received: the refused model routes as
 * exhausted until the reset the server named. A later usage read replaces it like
 * any older observation.
 */
export function recordServerQuotaRefusal(
  route: ProviderModelRoute,
  resetsAtEpochMs: number,
  observedAtEpochMs = Date.now(),
  subject: QuotaSubject = route.provider,
): void {
  ensureUsageSweepTimer();
  const written = writeScopeRouting(
    quotaFor(subject),
    `${SERVER_REFUSAL_SCOPE_PREFIX}${route.model}`,
    { trackingStatus: "tracked", balanceStatus: "exhausted", resetsAtEpochMs, observedAtEpochMs },
    { applicability: modelScopeApplicability(route), displayLabel: `${route.model} quota` },
  );
  if (written) emit();
}

export function setRoutingUsage(
  subject: QuotaSubject,
  next: RoutingUsageInput | RoutingUsageState | null,
): RoutingUsageState | null {
  ensureUsageSweepTimer();
  const quota = quotaFor(subject);
  if (writeScopeRouting(quota, GLOBAL_SCOPE_KEY, next)) emit();
  const stored = quota.scopes[GLOBAL_SCOPE_KEY]?.routing ?? null;
  return stored === null ? null : { ...stored };
}

/** Clears routing state only (both the legacy global scope and every scope's routing half), preserving any warning half where practical; every account's when none is named. */
export function clearRoutingUsage(subject?: QuotaSubject): void {
  const cleared = subject === undefined ? [...quotaByAccount.values()] : [quotaFor(subject)];
  if (cleared.map(clearRoutingScopes).includes(true)) emit();
}

function clearRoutingScopes({ scopes }: AccountQuota): boolean {
  let changed = false;
  for (const key of Object.keys(scopes)) {
    const entry = scopes[key];
    if (entry === undefined || entry.routing === null) continue;
    changed = true;
    if (entry.warning === null) delete scopes[key];
    else scopes[key] = { ...entry, routing: null };
  }
  return changed;
}

/** Routing state synthesized from a single raw RateLimitWindow entry (used for the Fable raw-window compatibility scope). */
function routingFromRawWindow(
  entry: WindowUtilizationReading,
  observedAtEpochMs: number,
): RoutingUsageState {
  const utilizationPct = normalizeUtilizationPct(entry.utilization);
  const resetsAtEpochMs = normalizeEpochMs(entry.resetsAt);
  return {
    trackingStatus: "tracked",
    observedAtEpochMs,
    balanceStatus: "unknown",
    ...(utilizationPct !== undefined ? { utilizationPct } : {}),
    ...(resetsAtEpochMs !== undefined ? { resetsAtEpochMs } : {}),
  };
}

export function defaultLimits(): UsageLimitState {
  return {
    status: "allowed",
    unifiedRateLimitFallbackAvailable: false,
    isOverageActive: false,
  };
}

interface ScopeDescription {
  applicability: ScopeApplicability;
  displayLabel: string;
}

/** What a scope written for the first time is, unless its writer says otherwise: the whole account. */
function accountWideScope({ provider }: AccountQuota): ScopeDescription {
  return { applicability: { type: "global" }, displayLabel: `${provider} usage limit` };
}

function putScope(quota: AccountQuota, entry: ScopedQuotaEntry): void {
  quota.scopes[entry.scopeKey] = entry;
}

function warningEqual(a: UsageWarning | null, b: UsageWarning | null): boolean {
  if (a === null || b === null) return a === b;
  return a.message === b.message && a.severity === b.severity;
}

/** Warning-only compatibility write: preserves the scope's routing half where practical. */
function writeScopeWarning(
  quota: AccountQuota,
  scopeKey: string,
  next: UsageWarning | null,
): boolean {
  const previous = quota.scopes[scopeKey];
  if (warningEqual(previous?.warning ?? null, next)) return false;
  if (next === null && (previous === undefined || previous.routing === null)) {
    delete quota.scopes[scopeKey];
    return true;
  }
  const { applicability, displayLabel } = previous ?? accountWideScope(quota);
  putScope(quota, {
    scopeKey,
    displayLabel,
    applicability,
    warning: next,
    routing: previous?.routing ?? null,
  });
  return true;
}

function normalizeAccountRoutingUsage(
  { snapshotReadAtEpochMs }: AccountQuota,
  input: RoutingUsageInput | RoutingUsageState | null | undefined,
  previous: RoutingUsageState | null,
): RoutingUsageState | null {
  const normalized = normalizeRoutingUsageInput(input, previous);
  return normalized === null || snapshotReadAtEpochMs === undefined
    ? normalized
    : { ...normalized, observedAtEpochMs: snapshotReadAtEpochMs };
}

/** Routing-only compatibility write: preserves the scope's warning half where practical. Always "changes" on a non-null write (matches legacy setRoutingUsage semantics). */
function writeScopeRouting(
  quota: AccountQuota,
  scopeKey: string,
  next: RoutingUsageInput | RoutingUsageState | null,
  description: ScopeDescription = accountWideScope(quota),
): boolean {
  const previous = quota.scopes[scopeKey];
  const normalized = normalizeAccountRoutingUsage(quota, next, previous?.routing ?? null);
  if (normalized === null) {
    if (previous === undefined || previous.routing === null) return false;
    if (previous.warning === null) delete quota.scopes[scopeKey];
    else putScope(quota, { ...previous, routing: null });
    return true;
  }
  const { applicability, displayLabel } = previous ?? description;
  putScope(quota, {
    scopeKey,
    displayLabel,
    applicability,
    warning: previous?.warning ?? null,
    routing: normalized,
  });
  return true;
}

registerUsageLimitsProvider({
  getSnapshot: getUsageLimitSnapshot,
  subscribe,
  warningForProvider,
  worstProviderWarning,
});
