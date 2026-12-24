import {
  type QuotaSubject,
  sessionQuotaAccount,
  subjectQuotaAccount,
} from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { normalizeEpochMs } from "@/engine/session/usage/routing-usage-normalize.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";

export type ProviderCooldownReason = "rate_limited" | "manual";

export interface ProviderCooldownRecord {
  provider: ProviderId;
  model: string | null;
  reason: ProviderCooldownReason;
  resetEpochMs: number | null;
  untilEpochMs: number;
  observedAtEpochMs: number;
}

export const DEFAULT_PROVIDER_COOLDOWN_MS = 60_000;

const PROVIDER_WIDE = "*";

interface AccountCooldown {
  accountId: string;
  record: ProviderCooldownRecord;
}

const cooldowns = new Map<string, AccountCooldown>();

function cooldownKey(account: QuotaAccount, model?: string | null): string {
  return `${account.id}\0${model ?? PROVIDER_WIDE}`;
}

function recordIfActive(key: string): ProviderCooldownRecord | null {
  const cooldown = cooldowns.get(key);
  if (cooldown === undefined) return null;
  if (Date.now() >= cooldown.record.untilEpochMs) {
    cooldowns.delete(key);
    return null;
  }
  return { ...cooldown.record };
}

export function markProviderCooldown(
  subject: QuotaSubject,
  resetEpochMs: number | null,
  reason: ProviderCooldownReason = "rate_limited",
  model?: string | null,
): void {
  const account = subjectQuotaAccount(subject);
  const observedAtEpochMs = Date.now();
  const normalizedResetEpochMs = normalizeEpochMs(resetEpochMs);
  const untilEpochMs = normalizedResetEpochMs ?? observedAtEpochMs + DEFAULT_PROVIDER_COOLDOWN_MS;
  const scopedModel = model && model.length > 0 ? model : null;
  cooldowns.set(cooldownKey(account, scopedModel), {
    accountId: account.id,
    record: {
      provider: account.provider,
      model: scopedModel,
      reason,
      resetEpochMs: normalizedResetEpochMs ?? null,
      untilEpochMs,
      observedAtEpochMs,
    },
  });
}

export function getProviderCooldown(
  provider: ProviderId,
  model?: string | null,
  session?: SessionSignInRef | null,
): ProviderCooldownRecord | null {
  const account = sessionQuotaAccount(session, provider);
  const providerWide = recordIfActive(cooldownKey(account));
  if (providerWide !== null) return providerWide;
  if (model === undefined || model === null || model.length === 0) return null;
  return recordIfActive(cooldownKey(account, model));
}

export function getProviderCooldowns(
  session?: SessionSignInRef | null,
): Partial<Record<ProviderId, ProviderCooldownRecord>> {
  const out: Partial<Record<ProviderId, ProviderCooldownRecord>> = {};
  for (const record of listProviderCooldowns(session)) {
    if (record.model === null) out[record.provider] = record;
  }
  return out;
}

export function listProviderCooldowns(session?: SessionSignInRef | null): ProviderCooldownRecord[] {
  const out: ProviderCooldownRecord[] = [];
  for (const [key, { accountId, record }] of cooldowns) {
    if (sessionQuotaAccount(session, record.provider).id !== accountId) continue;
    const active = recordIfActive(key);
    if (active !== null) out.push(active);
  }
  return out.sort((a, b) => {
    const providerOrder = a.provider.localeCompare(b.provider);
    if (providerOrder !== 0) return providerOrder;
    return (a.model ?? "").localeCompare(b.model ?? "");
  });
}

export function isProviderHealthy(
  provider: ProviderId,
  model?: string | null,
  session?: SessionSignInRef | null,
): boolean {
  return getProviderCooldown(provider, model, session) === null;
}

/** Clears one account's cooldowns; every other account keeps its own. */
export function clearProviderCooldown(subject: QuotaSubject): void {
  const { id } = subjectQuotaAccount(subject);
  dropCooldowns(({ accountId }) => accountId === id);
}

/** Forget the accounts of `provider` that no stored sign-in names any more. */
export function retainProviderCooldowns(
  provider: ProviderId,
  storedAccountIds: ReadonlySet<string>,
): void {
  dropCooldowns(
    ({ accountId, record }) => record.provider === provider && !storedAccountIds.has(accountId),
  );
}

function dropCooldowns(dropped: (cooldown: AccountCooldown) => boolean): void {
  for (const [key, cooldown] of cooldowns) if (dropped(cooldown)) cooldowns.delete(key);
}

export function clearProviderCooldowns(): void {
  cooldowns.clear();
}
