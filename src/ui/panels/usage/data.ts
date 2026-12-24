import { sessionQuotaAccount } from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { listProviderConfigs } from "@/engine/contract/registry.ts";
import type {
  AnthropicRateLimitUsage,
  AnthropicUsage,
} from "@/engine/providers/anthropic/usage.ts";
import type { AntigravityUsage } from "@/engine/providers/antigravity/usage.ts";
import type { CodexUsage } from "@/engine/providers/codex/usage.ts";
import type { DeepseekBalance } from "@/engine/providers/deepseek/usage.ts";
import { type KimiUsage, type KimiUsageRow } from "@/engine/providers/kimi/usage.ts";
import type { LoadState } from "@/engine/session/usage/account.ts";

export {
  beginUsageLoad,
  type LoadState,
  restartUsageLoad,
} from "@/engine/session/usage/account.ts";

import { mapWindowOrFamilyLabel } from "@/engine/session/usage/format.ts";
import {
  isRoutingStateBlocking,
  type RoutingUsageSnapshot,
  type RoutingUsageState,
} from "@/engine/session/usage/limits.ts";
import type { PlanQuotaData } from "@/engine/session/usage/plan-quota.ts";
import {
  emptyProviderUsage,
  type ProviderUsageTotals,
  totalProviderTokens,
  type UsageByProvider,
} from "@/engine/session/usage/provider.ts";
import type { ProviderCooldownRecord } from "@/engine/session/usage/provider-health.ts";
import { confirmedQuotaScopes } from "@/engine/session/usage/provider-routeability.ts";
import { isRoutingUsageExpired } from "@/engine/session/usage/routing-usage-normalize.ts";
import { QUOTA_BLOCK_PCT } from "@/engine/session/usage/thresholds.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

import { type HintAction, hintChord, hintFor, type PanelHint } from "@/ui/chrome/panel-hints.ts";
import { Color, type ColorValue } from "@/ui/theme/theme.ts";

type BaseTab = "general" | "history" | ProviderId;
export type UsageTab = BaseTab | `${ProviderId}:${string}`;
export type UsageInitialTab = BaseTab | "per_provider" | "current";

export type AnthropicUsageLoadState = LoadState<AnthropicUsage>;
export type CodexUsageLoadState = LoadState<CodexUsage>;
export type AntigravityUsageLoadState = LoadState<AntigravityUsage>;
export type PlanQuotaLoadState = LoadState<PlanQuotaData>;
export type KimiUsageLoadState = LoadState<KimiUsage>;
export type DeepseekBalanceLoadState = LoadState<DeepseekBalance>;

const XAI_QUOTA_DISPLAY_PCT = 95;

export interface UsageRow {
  label: string;
  value: string;
  muted?: boolean | undefined;
  valueColor?: ColorValue | undefined;
}

export function activityRows(usage: ProviderUsageTotals): UsageRow[] {
  return [
    { label: "Requests", value: formatCount(usage.requestCount) },
    { label: "Input tokens", value: formatCount(usage.inputTokens) },
    { label: "Output tokens", value: formatCount(usage.outputTokens) },
    { label: "Thinking tokens", value: formatCount(usage.thoughtTokens) },
    { label: "Total tokens", value: formatCount(totalProviderTokens(usage)) },
  ];
}

export function usageProviderIds(): ProviderId[] {
  return listProviderConfigs()
    .map((c) => c.provider.id)
    .filter((id) => id !== "openai");
}

export function providerRows(current: UsageByProvider, allTime: UsageByProvider): UsageRow[] {
  return usageProviderIds().map((provider) => {
    const currentUsage = current[provider] ?? emptyProviderUsage();
    const allTimeUsage = allTime[provider] ?? emptyProviderUsage();
    return {
      label: providerDisplayName(provider),
      value: `${formatTokenCount(totalProviderTokens(currentUsage))} current · ${formatTokenCount(totalProviderTokens(allTimeUsage))} all time`,
      muted: totalProviderTokens(currentUsage) === 0 && totalProviderTokens(allTimeUsage) === 0,
    };
  });
}

export function cooldownRows(cooldowns: ProviderCooldownRecord[]): UsageRow[] {
  if (cooldowns.length === 0) return [];
  return [
    {
      label: "Cooldowns",
      value: cooldowns.map(formatCooldownRecord).join(" · "),
      muted: true,
    },
  ];
}

/** What blocks routing in the snapshot taken for `session`. */
export function blockedRoutingRows(
  snapshot: RoutingUsageSnapshot,
  session?: SessionSignInRef | null,
): UsageRow[] {
  const blocks = new Set<string>();
  const warnings = new Set<string>();
  function observe(provider: ProviderId, label: string, state: RoutingUsageState): void {
    const pct = state.utilizationPct;
    if (isRoutingStateBlocking(state)) {
      const detail =
        pct !== undefined && pct >= QUOTA_BLOCK_PCT ? `${Math.floor(pct)}%` : "limit reached";
      blocks.add(`${label} ${detail}`);
      return;
    }
    if (
      provider === "xai" &&
      (state.trackingStatus === "tracked" || state.trackingStatus === "partial") &&
      pct !== undefined &&
      pct >= XAI_QUOTA_DISPLAY_PCT &&
      pct < QUOTA_BLOCK_PCT
    )
      warnings.add(`${label} ${Math.floor(pct)}%`);
  }

  for (const provider of Object.keys(snapshot.byProvider) as ProviderId[]) {
    const name = providerDisplayName(provider);
    const scopes = snapshot.byProviderScope?.[provider];
    if (!scopes) {
      const state = snapshot.byProvider[provider];
      if (state) observe(provider, name, state);
      continue;
    }
    for (const { applicability, routing } of confirmedQuotaScopes(
      sessionQuotaAccount(session, provider),
      Object.values(scopes),
    )) {
      if (!routing || applicability.type === "informational" || isRoutingUsageExpired(routing))
        continue;
      let label = name;
      if (applicability.type === "family")
        label += ` · ${mapWindowOrFamilyLabel(applicability.id)}`;
      if (applicability.type === "model") label += ` · ${applicability.id}`;
      observe(provider, label, routing);
    }
  }
  return [
    ...Array.from(blocks, (value, index) => ({
      label: index === 0 ? "Quota blocks" : "",
      value,
      valueColor: Color.error,
    })),
    ...Array.from(warnings, (value, index) => ({
      label: index === 0 ? "Quota warnings" : "",
      value,
      valueColor: Color.warning,
    })),
  ];
}

function formatCooldownRecord(record: ProviderCooldownRecord): string {
  const provider = providerDisplayName(record.provider);
  const scope = record.model === null ? provider : `${provider}/${record.model}`;
  const reset = formatUsageResetText(new Date(record.untilEpochMs).toISOString(), true, true);
  return `${scope} ${record.reason}${reset ? ` until ${reset}` : ""}`;
}

export function kimiRows(usage: KimiUsage): KimiUsageRow[] {
  return [usage.summary, ...usage.limits].filter((row): row is KimiUsageRow => row !== undefined);
}

export function kimiUsageLimit(row: KimiUsageRow): AnthropicRateLimitUsage {
  const utilization = row.limit > 0 ? (Math.max(0, row.used) / row.limit) * 100 : 0;
  const resetsAt =
    row.resetsAt ??
    (row.resetInSeconds && row.resetInSeconds > 0
      ? new Date(Date.now() + row.resetInSeconds * 1000).toISOString()
      : null);
  return { utilization, resetsAt };
}

export function formatUsageResetText(
  value: string | null,
  showTimezone: boolean,
  showTime: boolean,
): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const date = new Date(ms);
  const now = new Date();
  const minutes = date.getMinutes();
  const hoursUntilReset = (date.getTime() - now.getTime()) / 3_600_000;
  const timeZone = getShortTimeZone(date);
  if (hoursUntilReset > 24 || date.toDateString() !== now.toDateString()) {
    const resetText = showTime
      ? formatResetDateTime(date, now, minutes)
      : formatResetDate(date, now);
    return withTimezone(resetText, showTimezone, timeZone);
  }
  return withTimezone(
    date.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: minutes === 0 ? undefined : "2-digit",
      hour12: true,
    }),
    showTimezone,
    timeZone,
  );
}

export function formatResetDate(date: Date, now: Date): string {
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== now.getFullYear() ? "numeric" : undefined,
  });
}

export function formatResetDateTime(date: Date, now: Date, minutes: number): string {
  const timeText = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: minutes === 0 ? undefined : "2-digit",
    hour12: true,
  });
  return `${formatResetDate(date, now)} at ${timeText}`;
}

export function withTimezone(value: string, showTimezone: boolean, timeZone: string): string {
  const formatted = value.replace(/ ([AP]M)/i, (_match, ampm: string) => ampm.toLowerCase());
  return showTimezone ? `${formatted} (${timeZone})` : formatted;
}

import { getShortTimeZone } from "@/kernel/std/intl.ts";

export function initialUsageTab(initialTab: UsageInitialTab, current: ProviderId): BaseTab {
  return initialTab === "per_provider" || initialTab === "current" ? current : initialTab;
}

export function usageTabIndex(tabs: { id: UsageTab }[], selected: UsageTab): number {
  const index = tabs.findIndex((tab) => tab.id === selected);
  return index >= 0 ? index : 0;
}

export function emptyUsage(): ProviderUsageTotals {
  return emptyProviderUsage();
}

export function totalUsage(usageByProvider: UsageByProvider): ProviderUsageTotals {
  const total = emptyUsage();
  for (const usage of Object.values(usageByProvider)) {
    if (!usage) continue;
    total.requestCount += usage.requestCount;
    total.inputTokens += usage.inputTokens;
    total.outputTokens += usage.outputTokens;
    total.thoughtTokens += usage.thoughtTokens;
    total.cacheCreationInputTokens =
      (total.cacheCreationInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0);
    total.cacheReadInputTokens =
      (total.cacheReadInputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0);
  }
  return total;
}

export function formatCount(value: number): string {
  return Math.max(0, Math.floor(value)).toLocaleString("en-US");
}

export function formatTokenCount(value: number): string {
  return `${formatCount(value)} tokens`;
}

/** Footer hints from the shared dictionary, so /usage phrases actions like every panel. */
export function usageFooterHints({ canRefresh }: { canRefresh: boolean }): [string, string][] {
  const hints: HintAction[] = ["switch", ...(canRefresh ? (["refresh"] as const) : []), "close"];
  return hints.map((action) => hintPair(hintFor(action)));
}

/** The history tab's hints: from the tabs, down reaches the period; on it, the value changes. */
export function historyFooterHints({
  periodFocused,
  paged,
}: {
  periodFocused: boolean;
  paged: boolean;
}): [string, string][] {
  const focusHints: HintAction[] = periodFocused ? ["change", "tabs"] : ["switch", "return"];
  const hints: HintAction[] = [
    ...focusHints,
    ...(paged ? (["pageScroll"] as const) : []),
    "refresh",
    "close",
  ];
  return hints.map((action) => hintPair(hintFor(action)));
}

function hintPair(hint: PanelHint): [string, string] {
  return [hintChord(hint.keys), hint.label];
}
