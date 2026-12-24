import { pricingFor } from "@/engine/contract/pricing.ts";
import type { AnthropicRateLimitUsage } from "@/engine/providers/anthropic/usage.ts";
import type { CodexCredits } from "@/engine/providers/codex/usage.ts";
import { sumUsageTokens } from "@/engine/session/compact/token-count.ts";
import { costFor, formatCost } from "@/engine/session/usage/pricing.ts";
import {
  type ProviderUsageTotals,
  providerContextWarning,
  totalProviderTokens,
} from "@/engine/session/usage/provider.ts";
import type { ContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import { QUOTA_BLOCK_RATIO, QUOTA_WARN_RATIO } from "@/engine/session/usage/thresholds.ts";
import { usageErrorText } from "@/engine/session/usage/usage-error-text.ts";
import { hasQuotaWindowReset } from "@/engine/session/usage/window-reset.ts";
import { clamp } from "@/kernel/std/math.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import { spinnerFrame } from "@/ui/chrome/progress/index.ts";
import {
  type AnthropicUsageLoadState,
  type AntigravityUsageLoadState,
  type CodexUsageLoadState,
  type DeepseekBalanceLoadState,
  formatCount,
  formatUsageResetText,
  type KimiUsageLoadState,
  kimiRows,
  kimiUsageLimit,
  type LoadState,
  type PlanQuotaLoadState,
} from "@/ui/panels/usage/data.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { withUrlLinks } from "@/ui/transcript/entry-text.ts";

export interface UsageLoadView {
  provider: ProviderId;
  state: LoadState<unknown> | undefined;
  body: string[];
  width: number;
}

/**
 * A provider tab's body under its load status. This is the one place a tab
 * reports a failed refresh, so the provider bodies render their data only.
 */
export function usageLoadLines({ provider, state, body, width }: UsageLoadView): string[] {
  if (!state) return body;
  if (state.status === "loading") return readingLines(true, state.data ? body : null);
  if (state.status !== "error") return body;
  const failure = usageErrorText(provider, state.message);
  if (!state.data) return messageLines(failure, width, Color.error);
  return [
    warningLine(staleUsageHeader(state.fetchedAtEpochMs)),
    ...messageLines(failure, width, Color.warning),
    "",
    ...body,
  ];
}

function staleUsageHeader(fetchedAtEpochMs: number | undefined): string {
  const fetchedAt =
    fetchedAtEpochMs === undefined
      ? null
      : formatUsageResetText(new Date(fetchedAtEpochMs).toISOString(), false, true);
  if (!fetchedAt) return "Refresh failed · showing last-known usage";
  return `Refresh failed · showing usage from ${fetchedAt}`;
}

/** A tab's body while it reads: the loading row until data arrives, then the refreshing row over it. */
export function readingLines(reading: boolean, body: string[] | null): string[] {
  if (body === null) return [usageLoadingLine()];
  return reading ? [loadingLine("Refreshing usage…"), "", ...body] : body;
}

/** The row every tab shows until its first usage arrives. */
function usageLoadingLine(): string {
  return loadingLine("Loading usage…");
}

/** Glyph styled as the main working spinner draws it, so every wait reads the same. */
function loadingLine(label: string): string {
  return (
    renderTextWithStyles(spinnerFrame(Date.now()), { color: Color.primary, bold: true }) +
    renderTextWithStyles(` ${label}`, { color: Color.text })
  );
}

function mutedLine(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}

function warningLine(text: string): string {
  return renderTextWithStyles(text, { color: Color.warning });
}

/** A message wrapped to the width with its web addresses linked, so a long link stays whole. */
function messageLines(text: string, width: number, color: TerminalColor): string[] {
  return wrapProse(withUrlLinks(text), Math.max(1, width)).map((line) =>
    renderTextWithStyles(line, { color }),
  );
}

function boldLine(text: string): string {
  return renderTextWithStyles(text, { color: Color.text, bold: true });
}

function usageBarColor(ratio: number): TerminalColor {
  if (ratio <= 0) return Color.subtle;
  if (ratio >= QUOTA_BLOCK_RATIO) return Color.error;
  if (ratio >= QUOTA_WARN_RATIO) return Color.warning;
  return Color.panelAccent;
}

function usageBarSegment(ratio: number, width: number): string {
  const filled = ratio <= 0 ? 0 : Math.max(1, Math.min(width, Math.round(ratio * width)));
  const empty = Math.max(0, width - filled);
  let segment = "";
  if (filled > 0) {
    segment += renderTextWithStyles(Glyph.block.repeat(filled), { color: usageBarColor(ratio) });
  }
  if (empty > 0) {
    segment += renderTextWithStyles(Glyph.blockLight.repeat(empty), { color: Color.subtle });
  }
  return segment;
}

function limitBarLines(
  title: string,
  limit: AnthropicRateLimitUsage | null | undefined,
  maxContentWidth: number,
  extraSubtext?: string,
  showTimeInReset = true,
): string[] {
  if (!limit || limit.utilization === null) return [];
  const reset = formatUsageResetText(limit.resetsAt, true, showTimeInReset);
  const barWidth = maxContentWidth >= 62 ? 50 : Math.max(12, Math.min(40, maxContentWidth - 8));
  if (hasQuotaWindowReset(limit.resetsAt)) {
    return windowLines({
      title,
      bar: usageBarSegment(0, barWidth),
      subtext: [extraSubtext, `Reset ${reset}`, "current usage unknown until the next refresh"],
    });
  }
  const ratio = clamp(limit.utilization / 100, 0, 1);
  const usedText = `${Math.floor(limit.utilization)}% used`;
  return windowLines({
    title,
    bar:
      usageBarSegment(ratio, barWidth) +
      renderTextWithStyles(` ${usedText}`, { color: Color.text }),
    subtext: [extraSubtext, reset && `Resets ${reset}`],
  });
}

function windowLines({
  title,
  bar,
  subtext,
}: {
  title: string;
  bar: string;
  subtext: (string | null | undefined)[];
}): string[] {
  const subtextLine = subtext.filter(Boolean).join(" · ");
  const lines = [boldLine(title), bar];
  if (subtextLine.length > 0) lines.push(mutedLine(subtextLine));
  lines.push("");
  return lines;
}

export function anthropicPlanLines(
  state: AnthropicUsageLoadState,
  maxContentWidth: number,
): string[] {
  const data = state.data;
  if (!data) {
    if (state.status === "loaded") {
      return [mutedLine("/usage is only available for subscription plans.")];
    }
    return [usageLoadingLine()];
  }
  const limits = [
    { title: "Current session", limit: data.fiveHour },
    { title: "Current week (all models)", limit: data.sevenDay },
    { title: "Current week (Fable)", limit: data.sevenDayFable },
  ].filter((item) => item.limit !== undefined && item.limit !== null);

  const lines: string[] = [];
  if (limits.length === 0) {
    lines.push(mutedLine("/usage is only available for subscription plans."));
  }
  for (const { title, limit } of limits) {
    lines.push(...limitBarLines(title, limit, maxContentWidth));
  }
  return trimTrailingBlank(lines);
}

/** A Platform key has no plan: its usage is billed to the key's organization. */
export function codexApiKeyPlanLines(width: number): string[] {
  return messageLines(
    "Plan usage needs a ChatGPT sign-in; this Codex sign-in is an OpenAI API key.",
    width,
    Color.muted,
  );
}

export function unavailableQuotaLines(width: number): string[] {
  return messageLines("Live quota unavailable for this account.", width, Color.muted);
}

export function codexPlanLines(state: CodexUsageLoadState, maxContentWidth: number): string[] {
  const codexUsage = state.data;
  if (!codexUsage) {
    if (state.status === "loaded") {
      return [mutedLine("/usage is not available for this Codex account.")];
    }
    return [usageLoadingLine()];
  }
  const weekly = codexUsage.secondary ?? codexUsage.primary;
  const spark = codexUsage.additional?.find((limit) =>
    `${limit.id ?? ""} ${limit.label}`.toLowerCase().includes("spark"),
  );
  const creditText = formatCodexCreditsText(codexUsage.credits);
  const lines = [
    ...limitBarLines("Weekly", weekly, maxContentWidth),
    ...(spark?.secondary ? limitBarLines("Weekly · Spark", spark.secondary, maxContentWidth) : []),
    ...(creditText ? [mutedLine(creditText)] : []),
  ];
  return trimTrailingBlank(lines);
}

function formatCodexCreditsText(credits: CodexCredits | null | undefined): string | null {
  if (!credits) return null;
  if (credits.unlimited) return "Credits: Unlimited";
  if (!credits.hasCredits) return null;
  if (credits.balance !== null) {
    const numeric = Number(credits.balance);
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return "Credits: 0 credits";
      const rounded = Math.round(numeric);
      const formatted = rounded > 0 ? formatCount(rounded) : numeric.toFixed(2);
      return `Credits: ${formatted} credits`;
    }
  }
  return "Credits: Available";
}

export interface ProviderActivity {
  provider: ProviderId;
  model: string;
  usage: ProviderUsageTotals;
  offlineUsage: ProviderUsageTotals;
  context?: ContextUsageSnapshot | undefined;
}

export function antigravityPlanLines(
  state: AntigravityUsageLoadState,
  maxContentWidth: number,
  activity?: ProviderActivity,
): string[] {
  const localFallback = (): string[] => [
    mutedLine("Live quota unavailable for this Antigravity account."),
    ...(activity ? ["", ...localProviderLines(activity)] : []),
  ];

  if (!state.data) {
    if (state.status === "loaded") return localFallback();
    return [usageLoadingLine()];
  }

  const creditBalance = state.data.creditBalance;
  const creditLine =
    typeof creditBalance === "number"
      ? renderTextWithStyles(`Google One AI credits: ${creditBalance}`, {
          color: creditBalance === 0 ? Color.warning : Color.muted,
        })
      : null;

  if (state.data.groups.length === 0) {
    const lines = localFallback();
    if (creditLine) {
      lines.push("");
      lines.push(creditLine);
    }
    return lines;
  }

  const lines: string[] = [];
  for (const group of state.data.groups) {
    lines.push(boldLine(group.displayName));
    if (group.description) lines.push(mutedLine(group.description));
    lines.push("");
    for (const bucket of group.buckets) {
      lines.push(
        ...limitBarLines(
          bucket.displayName,
          { utilization: bucket.utilization, resetsAt: bucket.resetsAt },
          maxContentWidth,
        ),
      );
    }
  }
  if (creditLine) lines.push(creditLine);
  return trimTrailingBlank(lines);
}

export function kimiPlanLines(state: KimiUsageLoadState, maxContentWidth: number): string[] {
  const rows = state.data ? kimiRows(state.data) : [];
  if (rows.length === 0) {
    if (state.data || state.status === "loaded") return [mutedLine("No usage data available.")];
    return [usageLoadingLine()];
  }
  const lines: string[] = [];
  for (const row of rows) {
    lines.push(...limitBarLines(row.label, kimiUsageLimit(row), maxContentWidth));
  }
  return trimTrailingBlank(lines);
}

export function planQuotaLines(state: PlanQuotaLoadState, maxContentWidth: number): string[] {
  const data = state.data;
  if (!data) {
    if (state.status === "loaded") {
      return [mutedLine("Plan quota unavailable for this account.")];
    }
    return [usageLoadingLine()];
  }
  const lines: string[] = [];
  for (const win of data.windows) {
    lines.push(...limitBarLines(win.label, win.limit, maxContentWidth, win.detail));
  }
  return trimTrailingBlank(lines);
}

export function deepseekLines(
  balanceState: DeepseekBalanceLoadState,
  activity?: ProviderActivity,
): string[] {
  const lines = deepseekBalanceLines(balanceState);
  if (!activity) return lines;
  const { usage: localUsage, offlineUsage, model } = activity;
  lines.push("");
  lines.push(boldLine("Session totals"));
  lines.push(
    mutedLine(
      `${formatCount(totalProviderTokens(localUsage))} tokens this session · ${formatCount(totalProviderTokens(offlineUsage))} all time · ${model}`,
    ),
  );
  return lines;
}

function deepseekBalanceLines(balanceState: DeepseekBalanceLoadState): string[] {
  if (!balanceState.data) {
    if (balanceState.status === "loaded") {
      return [mutedLine("Balance unavailable for this DeepSeek account.")];
    }
    return [usageLoadingLine()];
  }
  const data = balanceState.data;
  const main = data.rows[0];
  const lines = [boldLine("Wallet")];
  if (main) {
    lines.push(
      renderTextWithStyles("Balance ", { color: Color.muted }) +
        renderTextWithStyles(formatBalance(main.totalBalance, main.currency), {
          color: data.isAvailable ? Color.primary : Color.warning,
          bold: true,
        }),
    );
    if (!data.isAvailable) {
      lines.push(warningLine("Account is not available for inference."));
    }
  } else {
    lines.push(mutedLine("No balance entries returned."));
  }
  return lines;
}

export function localProviderLines({
  provider,
  model,
  usage,
  offlineUsage,
  context,
}: ProviderActivity): string[] {
  const tokens =
    context?.measuredFor?.provider === provider && context.measuredFor.model === model
      ? sumUsageTokens(context)
      : null;
  const warning = tokens === null ? null : providerContextWarning(provider, model, tokens);
  const pricing = pricingFor(provider, model);
  const cost = pricing ? costFor(usage, pricing) : null;
  const offlineCost = pricing ? costFor(offlineUsage, pricing) : null;

  const currentSubtext = [
    `${formatCount(totalProviderTokens(usage))} tokens`,
    cost && formatCost(cost.total),
    model,
  ]
    .filter(Boolean)
    .join(" · ");
  const allTimeSubtext = [
    `${formatCount(totalProviderTokens(offlineUsage))} tokens`,
    offlineCost && formatCost(offlineCost.total),
    offlineUsage.lastModel ?? model,
  ]
    .filter(Boolean)
    .join(" · ");

  const lines = [
    boldLine("Current session"),
    mutedLine(currentSubtext),
    "",
    boldLine("All time"),
    mutedLine(allTimeSubtext),
  ];
  if (warning) {
    lines.push("");
    lines.push(
      renderTextWithStyles(warning.message, {
        color: warning.severity === "error" ? Color.error : Color.warning,
      }),
    );
  }
  return lines;
}

function formatBalance(value: number, currency: string): string {
  const symbol = currencySymbol(currency);
  if (symbol) return `${symbol}${value.toFixed(2)}`;
  return `${value.toFixed(2)} ${currency}`;
}

function currencySymbol(currency: string): string {
  if (currency === "USD") return "$";
  if (currency === "CNY") return "¥";
  return "";
}

function trimTrailingBlank(lines: string[]): string[] {
  const out = [...lines];
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}
