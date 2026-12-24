import type {
  UsageHistoryRange,
  UsageHistoryRow,
  UsageHistoryTokens,
} from "@/engine/session/usage/history.ts";
import { formatCost } from "@/engine/session/usage/pricing.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color, Glyph } from "@/ui/theme/theme.ts";
import { formatCount, type UsageRow } from "./data.ts";

/** The periods the history view covers, each counted in the user's local days ending today. */
export const USAGE_PERIODS = [
  { id: "today", label: "Today", days: 1 },
  { id: "week", label: "7 days", days: 7 },
  { id: "month", label: "30 days", days: 30 },
] as const;

export type UsagePeriod = (typeof USAGE_PERIODS)[number];
export type UsagePeriodId = UsagePeriod["id"];

export const USAGE_PERIOD_LABELS: readonly string[] = USAGE_PERIODS.map(({ label }) => label);

const HOUR_MS = 3_600_000;

interface SpendTotals {
  requests: number;
  tokens: UsageHistoryTokens;
  /** Summed over the rows that have a price; null when none has one. */
  costUsd: number | null;
  /** True when some row in the sum has no known price. */
  unpriced: boolean;
}

export interface ModelSpend extends SpendTotals {
  providerName: string;
  model: string;
}

export interface DaySpend extends SpendTotals {
  /** Local midnight of the day. */
  dayStartMs: number;
}

export interface UsageHistorySummary {
  firstDayMs: number;
  lastDayMs: number;
  totals: SpendTotals;
  models: ModelSpend[];
  /** Only the days that recorded spend, newest first. */
  days: DaySpend[];
}

export function stepUsagePeriod(current: UsagePeriodId, step: 1 | -1): UsagePeriodId {
  const index = USAGE_PERIODS.findIndex((period) => period.id === current);
  const next = (index + step + USAGE_PERIODS.length) % USAGE_PERIODS.length;
  return USAGE_PERIODS[next]?.id ?? "today";
}

export function usagePeriod(id: UsagePeriodId): UsagePeriod {
  return USAGE_PERIODS.find((period) => period.id === id) ?? USAGE_PERIODS[0];
}

function localDayStart(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function firstDayOf(period: UsagePeriod, nowMs: number): number {
  const today = new Date(localDayStart(nowMs));
  return new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - (period.days - 1),
  ).getTime();
}

/**
 * The hours to ask the history for. Rows come by UTC hour, so the range starts at
 * the hour holding the first local midnight and the summary keeps only the rows
 * whose hour starts on one of the period's local days.
 */
export function usageHistoryRange(period: UsagePeriod, nowMs: number): UsageHistoryRange {
  const since = Math.floor(firstDayOf(period, nowMs) / HOUR_MS) * HOUR_MS;
  return { since, until: Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS };
}

function emptyTotals(): SpendTotals {
  return {
    requests: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
    costUsd: null,
    unpriced: false,
  };
}

function addRow(target: SpendTotals, row: UsageHistoryRow): void {
  target.requests += row.requests;
  target.tokens.input += row.tokens.input;
  target.tokens.cacheRead += row.tokens.cacheRead;
  target.tokens.cacheWrite += row.tokens.cacheWrite;
  target.tokens.output += row.tokens.output;
  target.tokens.reasoning += row.tokens.reasoning;
  if (row.costUsd === null) target.unpriced = true;
  else target.costUsd = (target.costUsd ?? 0) + row.costUsd;
}

function totalTokens(tokens: UsageHistoryTokens): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
}

/** Groups the history's rows by the user's local day and by model. */
export function summarizeUsageHistory(
  rows: readonly UsageHistoryRow[],
  period: UsagePeriod,
  nowMs: number,
): UsageHistorySummary {
  const firstDayMs = firstDayOf(period, nowMs);
  const lastDayMs = localDayStart(nowMs);
  const totals = emptyTotals();
  const models = new Map<string, ModelSpend>();
  const days = new Map<number, DaySpend>();
  for (const row of rows) {
    const dayStartMs = localDayStart(Date.parse(row.hourStart));
    if (dayStartMs < firstDayMs || dayStartMs > lastDayMs) continue;
    addRow(totals, row);
    const modelKey = `${row.provider}\u0000${row.model}`;
    const model = models.get(modelKey) ?? {
      ...emptyTotals(),
      providerName: row.providerName,
      model: row.model,
    };
    addRow(model, row);
    models.set(modelKey, model);
    const day = days.get(dayStartMs) ?? { ...emptyTotals(), dayStartMs };
    addRow(day, row);
    days.set(dayStartMs, day);
  }
  return {
    firstDayMs,
    lastDayMs,
    totals,
    models: [...models.values()].sort(
      (a, b) => totalTokens(b.tokens) - totalTokens(a.tokens) || a.model.localeCompare(b.model),
    ),
    days: [...days.values()].sort((a, b) => b.dayStartMs - a.dayStartMs),
  };
}

function dayLabel(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function shortDay(ms: number): string {
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function costText(totals: SpendTotals): string {
  if (totals.costUsd === null) return "no known price";
  return totals.unpriced
    ? `${formatCost(totals.costUsd)} for priced models`
    : formatCost(totals.costUsd);
}

export function periodDaysText(summary: UsageHistorySummary): string {
  if (summary.firstDayMs === summary.lastDayMs) return `${dayLabel(summary.lastDayMs)}, local time`;
  return `${shortDay(summary.firstDayMs)} to ${shortDay(summary.lastDayMs)}, local time`;
}

export function historyTotalRows(totals: SpendTotals): UsageRow[] {
  return [
    { label: "Requests", value: formatCount(totals.requests) },
    { label: "Input tokens", value: formatCount(totals.tokens.input) },
    { label: "Output tokens", value: formatCount(totals.tokens.output) },
    { label: "Cache read tokens", value: formatCount(totals.tokens.cacheRead) },
    { label: "Cache write tokens", value: formatCount(totals.tokens.cacheWrite) },
    { label: "Cost", value: costText(totals), muted: totals.costUsd === null },
  ];
}

/** Each number is followed by what it counts, so the line reads in order. */
function modelFacts(model: ModelSpend): string[] {
  const cached = model.tokens.cacheRead + model.tokens.cacheWrite;
  return [
    `${formatCount(model.requests)} ${model.requests === 1 ? "request" : "requests"}`,
    `${formatCount(model.tokens.input)} input`,
    `${formatCount(model.tokens.output)} output`,
    `${formatCount(cached)} cached`,
    model.costUsd === null ? "no known price" : `cost ${formatCost(model.costUsd)}`,
  ];
}

function dayFacts(day: DaySpend): string[] {
  return [
    `${formatCount(day.requests)} ${day.requests === 1 ? "request" : "requests"}`,
    `${formatCount(totalTokens(day.tokens))} tokens`,
    ...(day.costUsd === null
      ? []
      : [`${day.unpriced ? "priced cost" : "cost"} ${formatCost(day.costUsd)}`]),
  ];
}

/** Facts joined by the divider and wrapped between facts, never inside one. */
function factLines(facts: readonly string[], indent: string, width: number): string[] {
  const room = Math.max(1, width - stringWidth(indent));
  const lines: string[] = [];
  let line = "";
  for (const fact of facts) {
    const joined = line.length === 0 ? fact : line + Glyph.divider + fact;
    if (line.length > 0 && stringWidth(joined) > room) {
      lines.push(line);
      line = fact;
    } else {
      line = joined;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.map((text) => indent + text);
}

export function historyModelLines(models: readonly ModelSpend[], width: number): string[] {
  const lines: string[] = [];
  for (const model of models) {
    const name =
      model.model.length > 0 ? `${model.providerName} ${model.model}` : model.providerName;
    lines.push(renderTextWithStyles(`  ${name}`, { color: Color.text }));
    for (const line of factLines(modelFacts(model), "    ", width))
      lines.push(renderTextWithStyles(line, { color: Color.muted }));
  }
  return lines;
}

export function historyDayLines(days: readonly DaySpend[], width: number): string[] {
  const labelWidth = Math.max(...days.map((day) => stringWidth(dayLabel(day.dayStartMs))));
  const lines: string[] = [];
  for (const day of days) {
    const label = dayLabel(day.dayStartMs).padEnd(labelWidth + 2);
    const [first, ...rest] = factLines(dayFacts(day), "", Math.max(1, width - 2 - label.length));
    lines.push(
      renderTextWithStyles(`  ${label}`, { color: Color.text }) +
        renderTextWithStyles(first ?? "", { color: Color.text }),
    );
    for (const line of rest)
      lines.push(
        renderTextWithStyles(`  ${" ".repeat(label.length)}${line}`, { color: Color.text }),
      );
  }
  return lines;
}

export const PRICE_SOURCE_NOTE =
  "Costs use the agent's own price table; a model with no known price shows tokens only.";
