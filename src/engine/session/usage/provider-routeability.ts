import { sessionQuotaAccount } from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import {
  getProviderScopeEntries,
  isRoutingStateBlocking,
  isServerRefusalScope,
  type RoutingUsageState,
  type ScopedQuotaEntry,
  worseRoutingState,
} from "@/engine/session/usage/limits.ts";
import {
  getProviderCooldown,
  type ProviderCooldownRecord,
} from "@/engine/session/usage/provider-health.ts";
import { EPOCHLESS_ROUTING_TTL_MS } from "@/engine/session/usage/routing-usage-normalize.ts";
import { scopeAppliesToRoute } from "@/engine/session/usage/scope-applicability.ts";
import { QUOTA_BLOCK_PCT } from "@/engine/session/usage/thresholds.ts";
import type { ProviderAllocation } from "@/kernel/channels/usage-limits.ts";
import { formatResetTime } from "@/kernel/std/intl.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";

export type ProviderRoutingUsageSource = "explicit" | "unobserved";

/**
 * How long a quota observation speaks for the present once every usage read
 * after it has failed. The same bound already retires an observation with no
 * reset epoch to re-validate it; an observation whose re-validation keeps
 * failing is in the same position.
 */
export const UNCONFIRMED_QUOTA_OBSERVATION_TTL_MS = EPOCHLESS_ROUTING_TTL_MS;

/** The usage reads routeability leans on, supplied by the provider layer. */
export interface ProviderQuotaReads {
  /** Adopts a newer read another process made of the account's usage. */
  sync(account: QuotaAccount): void;
  /** When the account's latest usage read failed, or null when it succeeded or never ran. */
  lastFailedReadAtEpochMs(account: QuotaAccount): number | null;
  /**
   * Reads the usage of the account that answers for `session` now, or serves a read young
   * enough to count as now; settles within one usage read's bound, or once `signal` aborts.
   */
  confirm(
    provider: ProviderId,
    session: SessionSignInRef | null | undefined,
    signal?: AbortSignal,
  ): Promise<void>;
}

let quotaReads: ProviderQuotaReads | undefined;

export function registerProviderQuotaReads(reads: ProviderQuotaReads | undefined): void {
  quotaReads = reads;
}

/** One fresh usage read of the account that answers for `session`, when the provider layer can make one. */
export async function confirmProviderQuota(
  provider: ProviderId,
  session: SessionSignInRef | null | undefined,
  signal?: AbortSignal,
): Promise<void> {
  await quotaReads?.confirm(provider, session, signal);
}

export interface ProviderRoutingUsage {
  state: RoutingUsageState;
  source: ProviderRoutingUsageSource;
}

export interface ProviderRouteability {
  routing: ProviderRoutingUsage;
  cooldown: ProviderCooldownRecord | null;
  usable: boolean;
  notes: string[];
  blockedReasons: string[];
  // True when the block came from quota observations (exhausted balance or the
  // 100% utilization gate) rather than cooldowns/credentials. Structured so the
  // quota-fallback gate never has to parse reason strings.
  quotaBlocked: boolean;
}

/**
 * Live routing eligibility for one provider on the account that answers for
 * `session`, derived from the scoped quota SoT. Every LIVE scope applicable to (provider, model) is checked:
 * the "global" scope always applies, a "family" scope applies when `model`
 * normalizes into that family (see familyForModel below), a "model" scope
 * applies on an exact normalized-id match, and "informational" scopes never
 * apply (visible in the /usage panel, never route-applicable). Exhaustion is
 * live state: the block holds exactly while an applicable scope's balance is
 * exhausted (or a tracked/partial window sits at 100% without an explicit
 * available balance observation in THAT SAME scope), and a refresh that shows
 * recovery — or the window's reset epoch passing — makes the provider usable
 * again immediately. An `available` scope never suppresses a DIFFERENT
 * scope's block (e.g. Antigravity's Gemini family being available never
 * un-blocks an exhausted Claude/GPT family). There is no active-provider
 * exemption: the main session's own provider is blocked for delegated work
 * too when it is exhausted (`activeProvider` is retained for call
 * compatibility only). An observation older than
 * UNCONFIRMED_QUOTA_OBSERVATION_TTL_MS that a later usage read failed to
 * re-confirm routes as unknown, and unknown never blocks; a quota refusal a
 * model request received blocks its model until the reset it named.
 */
export function providerRouteability(
  provider: ProviderId,
  activeProvider?: ProviderId,
  model?: string | null,
  session?: SessionSignInRef | null,
): ProviderRouteability {
  void activeProvider;
  quotaReads?.sync(sessionQuotaAccount(session, provider));
  const allocation: ProviderAllocation =
    model === undefined || model === null ? { provider } : { provider, model };
  const applicableScopes = applicableScopeEntries(allocation, session);
  const routing = effectiveRoutingUsage(applicableScopes);
  const cooldown = getProviderCooldown(provider, model, session);
  const notes = routingUsageNotes(routing);
  const blockedReasons: string[] = [];
  if (cooldown !== null)
    blockedReasons.push(cooldownUntilText(cooldown.untilEpochMs, cooldown.reason, cooldown.model));

  let quotaBlocked = false;
  for (const scope of applicableScopes) {
    if (scope.routing === null) continue;
    if (!isRoutingStateBlocking(scope.routing)) continue;
    blockedReasons.push(quotaBlockReason(scope));
    quotaBlocked = true;
  }

  return {
    routing,
    cooldown,
    usable: blockedReasons.length === 0,
    notes,
    blockedReasons,
    quotaBlocked,
  };
}

export function providerRoutingUsage(
  provider: ProviderId,
  session?: SessionSignInRef | null,
): ProviderRoutingUsage {
  quotaReads?.sync(sessionQuotaAccount(session, provider));
  return effectiveRoutingUsage(applicableScopeEntries({ provider }, session));
}

/** Every live scope applicable to one route: provider-wide + matching family/model scopes. */
function applicableScopeEntries(
  allocation: ProviderAllocation,
  session?: SessionSignInRef | null,
): ScopedQuotaEntry[] {
  const entries = getProviderScopeEntries(allocation.provider, session);
  const applicable =
    allocation.model === undefined
      ? entries.filter((entry) => entry.applicability.type === "global")
      : entries.filter((entry) => scopeAppliesToRoute(entry.applicability, allocation));
  return confirmedQuotaScopes(sessionQuotaAccount(session, allocation.provider), applicable);
}

export function confirmedQuotaScopes(
  account: QuotaAccount,
  entries: ScopedQuotaEntry[],
): ScopedQuotaEntry[] {
  const failedReadAtEpochMs = quotaReads?.lastFailedReadAtEpochMs(account) ?? null;
  if (failedReadAtEpochMs === null) return entries;
  const now = Date.now();
  // A refusal the server gave a model request stands until its reset, whatever reads failed.
  return entries.map((entry) =>
    entry.routing !== null &&
    !isServerRefusalScope(entry.scopeKey) &&
    isUnconfirmed(entry.routing, failedReadAtEpochMs, now)
      ? { ...entry, routing: unconfirmedRoutingUsage(entry.routing) }
      : entry,
  );
}

function isUnconfirmed(
  state: RoutingUsageState,
  failedReadAtEpochMs: number,
  atEpochMs: number,
): boolean {
  return (
    failedReadAtEpochMs > state.observedAtEpochMs &&
    atEpochMs - state.observedAtEpochMs >= UNCONFIRMED_QUOTA_OBSERVATION_TTL_MS
  );
}

function unconfirmedRoutingUsage(state: RoutingUsageState): RoutingUsageState {
  return {
    trackingStatus: "unknown",
    observedAtEpochMs: state.observedAtEpochMs,
    balanceStatus: "unknown",
  };
}

/** The worst applicable routing state across the given scopes (blocking/exhausted first, then highest utilization). */
function effectiveRoutingUsage(scopes: readonly ScopedQuotaEntry[]): ProviderRoutingUsage {
  let best: RoutingUsageState | null = null;
  for (const scope of scopes) {
    if (scope.routing === null) continue;
    best = best === null ? scope.routing : worseRoutingState(best, scope.routing);
  }
  if (best === null) return { state: unknownRoutingUsage(), source: "unobserved" };
  return { state: best, source: "explicit" };
}

function unknownRoutingUsage(): RoutingUsageState {
  return {
    trackingStatus: "unknown",
    observedAtEpochMs: Date.now(),
    balanceStatus: "unknown",
  };
}

function routingUsageNotes(routing: ProviderRoutingUsage): string[] {
  const notes: string[] = [];
  const state = routing.state;
  if (state.trackingStatus === "unknown") {
    notes.push("tracking unknown; user responsibility");
  } else if (state.trackingStatus === "untracked") {
    notes.push("tracking untracked; user responsibility");
  } else if (state.trackingStatus === "partial") {
    if (state.utilizationPct !== undefined) {
      notes.push(`partial tracking; utilization ${formatPct(state.utilizationPct)}%`);
    } else {
      notes.push("partial tracking; usage unknown");
    }
  } else if (state.utilizationPct !== undefined) {
    notes.push(`tracked utilization ${formatPct(state.utilizationPct)}%`);
  } else {
    notes.push("tracked usage unavailable; user responsibility");
  }

  if (state.balanceStatus === "unknown") {
    notes.push("balance unknown; user responsibility");
  } else if (state.balanceStatus === "available") {
    notes.push("balance available");
  }

  if (routing.source === "explicit" && state.resetsAtEpochMs !== undefined) {
    notes.push(`resets at ${state.resetsAtEpochMs}`);
  }
  return notes;
}

/** Human-readable reset suffix for quota block reasons (empty when unknown/past). */
function resetSuffix(resetsAtEpochMs: number | undefined): string {
  if (resetsAtEpochMs === undefined) return "";
  const text = formatResetTime(Math.floor(resetsAtEpochMs / 1000));
  return text === null ? "" : ` (resets ${text})`;
}

function formatPct(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

function cooldownUntilText(untilEpochMs: number, reason: string, model: string | null): string {
  const scope = model === null ? "provider" : `model ${model}`;
  return `${scope} cooldown until ${untilEpochMs} (${reason})`;
}

/** Blocked-reason text for one applicable scope, including its display label so multi-scope providers name the exact window. */
function quotaBlockReason(scope: ScopedQuotaEntry): string {
  const state = scope.routing;
  if (state === null) return scope.displayLabel;
  if (state.balanceStatus === "exhausted") {
    return `${scope.displayLabel}: balance exhausted${resetSuffix(state.resetsAtEpochMs)}`;
  }
  return `${scope.displayLabel}: ${state.trackingStatus} utilization ${formatPct(state.utilizationPct ?? 0)}% >= ${QUOTA_BLOCK_PCT}% threshold${resetSuffix(state.resetsAtEpochMs)}`;
}
