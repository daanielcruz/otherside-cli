import { sessionQuotaAccount, signInQuotaAccount } from "@/engine/accounts/quota-account.ts";
import {
  resolveExtraSignIn,
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
  STANDARD_SIGN_IN,
  sessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import { listProviderConfigs } from "@/engine/contract/registry.ts";
import { hasSessionProviderCredential } from "@/engine/model/facts/provider-usability.ts";
import {
  cachedProviderBalance,
  cachedProviderUsage,
  QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  type QuotaRefreshOutcome,
  quotaRefreshMeta,
  refreshProviderQuota,
  subscribeQuotaReads,
} from "@/engine/providers/quota-refresh.ts";
import type { ProviderBalance } from "@/engine/session/usage/balance.ts";
import {
  getProviderScopeEntries,
  getRoutingUsage,
  type RoutingUsageState,
  type ScopedQuotaEntry,
  subscribe as subscribeUsageLimits,
  type UsageWarning,
  warningForProvider,
} from "@/engine/session/usage/limits.ts";
import {
  type AccountUsageResets,
  refreshResetStatus,
  resetsAnswerFor,
  subscribeUsageResets,
  usageResetsSnapshot,
} from "@/engine/session/usage/resets.ts";
import { usageErrorText } from "@/engine/session/usage/usage-error-text.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { loadAll } from "@/kernel/storage/credentials.ts";

interface RetainedUsage<T> {
  data: T | null;
  fetchedAtEpochMs?: number | undefined;
}

export type LoadState<T> =
  | ({ status: "idle" | "loading" } & RetainedUsage<T>)
  | ({
      status: "loaded";
      source?: Extract<QuotaRefreshOutcome, { ok: true }>["source"];
    } & RetainedUsage<T>)
  | ({ status: "error"; message: string } & RetainedUsage<T>);

export function restartUsageLoad<T>(current: LoadState<T>): LoadState<T> {
  return { status: "idle", ...retainedUsage(current) };
}

export function beginUsageLoad<T>(current: LoadState<T>): LoadState<T> {
  return { status: "loading", ...retainedUsage(current) };
}

function retainedUsage<T>({ data, fetchedAtEpochMs }: LoadState<T>): RetainedUsage<T> {
  return { data, fetchedAtEpochMs };
}

/** One account's usage for display: the standard sign-in's, or the extra's that `extraSignInId` names. */
export async function loadProviderUsage<T>(
  provider: ProviderId,
  extraSignInId?: string,
): Promise<LoadState<T>> {
  try {
    const signIn =
      extraSignInId === undefined ? STANDARD_SIGN_IN : resolveExtraSignIn(provider, extraSignInId);
    return await loadSignInUsage(provider, signIn);
  } catch (error) {
    // A sign-in that cannot be used vouches for no data, whatever was shown before.
    return { status: "error", data: null, message: errorMessage(error) };
  }
}

async function loadSignInUsage<T>(
  provider: ProviderId,
  signIn: SessionSignIn,
): Promise<LoadState<T>> {
  const account = signInQuotaAccount(provider, signIn);
  const outcome = await refreshProviderQuota(provider, {
    signIn,
    maxAgeMs: QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  });
  const { lastError, lastSuccessAtEpochMs } = quotaRefreshMeta(account);
  const retained = {
    data: cachedProviderUsage(account) as T | null,
    fetchedAtEpochMs: lastSuccessAtEpochMs ?? undefined,
  };
  if (!outcome.ok) return { status: "error", ...retained, message: outcome.error };
  if (outcome.source === "unsupported")
    return { status: "loaded", data: null, source: "unsupported" };
  if (outcome.source === "cache" && lastError) {
    return { status: "error", ...retained, message: lastError };
  }
  return { status: "loaded", ...retained, source: outcome.source };
}

export interface AccountBalance extends ProviderBalance {
  /** When the payload these entries come from was read. */
  readAt: string;
}

export interface AccountUsage {
  providers: {
    id: ProviderId;
    name: string;
    scopes: ScopedQuotaEntry[];
    routing: RoutingUsageState | null;
    warning: UsageWarning | null;
    planLabel?: string;
    resets?: AccountUsageResets;
    /** Present once a read of a provider that reports money has succeeded; kept through a later failure. */
    balance?: AccountBalance;
    /** The last usage read failed, in words; any balance above is the last one read. */
    usageError?: string;
  }[];
}

/** Calls `listener` whenever anything the account usage snapshot carries may have changed. */
export function subscribeAccountUsage(listener: () => void): () => void {
  const stops = [subscribeUsageLimits, subscribeQuotaReads, subscribeUsageResets].map((subscribe) =>
    subscribe(listener),
  );
  return () => {
    for (const stop of stops) stop();
  };
}

/** Every provider the session can use, as the account that answers for the session on it. */
export async function accountUsage(session?: SessionSignInRef | null): Promise<AccountUsage> {
  const credentials = await loadAll();
  const providers = listProviderConfigs().filter(({ provider: { id } }) =>
    hasSessionProviderCredential(credentials, id, session),
  );
  return {
    providers: providers.map(({ provider: { id } }) => {
      const account = sessionQuotaAccount(session, id);
      const planLabel = usagePlanLabel(cachedProviderUsage(account));
      const resets = resetsAnswerFor(account) ? usageResetsSnapshot(id) : undefined;
      const balance = accountBalance(account);
      const { lastError } = quotaRefreshMeta(account);
      return {
        id,
        name: providerDisplayName(id),
        scopes: getProviderScopeEntries(id, session),
        routing: getRoutingUsage(id, session),
        warning: warningForProvider(id, session),
        ...(planLabel && { planLabel }),
        ...(resets && { resets }),
        ...(balance && { balance }),
        ...(lastError && { usageError: usageErrorText(id, lastError) }),
      };
    }),
  };
}

function accountBalance(account: QuotaAccount): AccountBalance | null {
  const balance = cachedProviderBalance(account);
  const { lastSuccessAtEpochMs } = quotaRefreshMeta(account);
  if (balance === null || lastSuccessAtEpochMs === null) return null;
  return { ...balance, readAt: new Date(lastSuccessAtEpochMs).toISOString() };
}

function usagePlanLabel(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  if (typeof payload.level === "string" && payload.level) return payload.level;
  if (typeof payload.planType === "string" && payload.planType) return payload.planType;
  return undefined;
}

export async function refreshAccountUsage(
  session?: SessionSignInRef | null,
): Promise<AccountUsage> {
  const { providers } = await accountUsage(session);
  await Promise.all(
    providers.flatMap(({ id }) => {
      // A sign-in that can no longer be used has nothing to ask with.
      if (sessionSignInStop(session, id) !== null) return [];
      const resets = resetsAnswerFor(sessionQuotaAccount(session, id));
      return [
        loadSignInUsage(id, resolveSessionSignIn(session, id)),
        ...(resets ? [refreshResetStatus(id)] : []),
      ];
    }),
  );
  return accountUsage(session);
}
