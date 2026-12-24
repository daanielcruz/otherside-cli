import { providerEndpoint } from "@/devtools/config.ts";
import type { QuotaSubject } from "@/engine/accounts/quota-account.ts";
import { type SessionSignIn, STANDARD_SIGN_IN } from "@/engine/accounts/session-sign-in.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { saveProviderPlan } from "@/engine/providers/_shared/plan.ts";
import { usageFetchSignal } from "@/engine/providers/_shared/usage-fetch.ts";
import type { AnthropicRateLimitUsage } from "@/engine/providers/anthropic/usage.ts";
import { currentZaiChatCredential } from "@/engine/providers/zai/auth.ts";
import {
  applyPlanQuotaWarning,
  type PlanQuotaData,
  type PlanQuotaWindow,
} from "@/engine/session/usage/plan-quota.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { PROVIDER_LABELS } from "@/kernel/std/types/provider-ids.ts";

const QUOTA_URL = providerEndpoint(
  "zai",
  "usage",
  "https://api.z.ai/api/monitor/usage/quota/limit",
);
const FULL_PERCENT = 100;

export async function fetchZaiUsage(
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<PlanQuotaData | null> {
  const apiKey = await currentZaiChatCredential(signIn);
  const resp = await fetch(QUOTA_URL, {
    ...signInConnectionInit("zai", signIn),
    method: "GET",
    headers: { authorization: apiKey },
    signal: usageFetchSignal(),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`HTTP ${resp.status}: ${truncateEllipsis(text, 240)}`);
  }
  const payload = await resp.json();
  assertSuccessfulPayload(payload);
  const parsed = parseZaiUsagePayload(payload);
  if (signIn.kind === "standard" && parsed?.level) void saveProviderPlan("zai", parsed.level);
  return parsed;
}

export function applyZaiQuotaWarning(
  usage: PlanQuotaData | null,
  subject: QuotaSubject = "zai",
): void {
  applyPlanQuotaWarning(subject, usage, PROVIDER_LABELS.zai);
}

export function parseZaiUsagePayload(value: unknown): PlanQuotaData | null {
  const root = objectValue(value);
  const data = objectValue(root?.data);
  if (!data) return null;
  const rawLimits = Array.isArray(data.limits) ? data.limits : [];
  const windows: PlanQuotaWindow[] = [];
  for (const entry of rawLimits) {
    const obj = objectValue(entry);
    if (!obj) continue;
    const window = limitToWindow(obj);
    if (window) windows.push(window);
  }
  if (windows.length === 0) return null;
  return { level: planLevel(data), windows };
}

function assertSuccessfulPayload(value: unknown): void {
  const root = objectValue(value);
  const code = numberValue(root?.code);
  const failed = root?.success === false || (code !== null && code !== 0 && code !== 200);
  if (!failed) return;
  const msg = nullableString(root?.msg) ?? "unknown error";
  throw new Error(`zai usage ${code ?? "error"}: ${truncateEllipsis(msg, 240)}`);
}

function limitToWindow(obj: Record<string, unknown>): PlanQuotaWindow | null {
  if (!nullableString(obj.type)) return null;
  const utilization = limitUtilization(obj);
  if (utilization === null) return null;
  const limit: AnthropicRateLimitUsage = {
    utilization,
    resetsAt: resetIso(obj.nextResetTime),
  };
  return {
    label: limitLabel(obj),
    limit,
    detail: limitDetail(obj),
  };
}

function isTokenOrCreditLimit(type: string | null): boolean {
  return type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT";
}

function limitLabel(obj: Record<string, unknown>): string {
  const type = nullableString(obj.type);
  const unit = numberValue(obj.unit);
  const number = numberValue(obj.number);
  if (type === "TIME_LIMIT") return "MCP quota";
  if (isTokenOrCreditLimit(type) && unit === 3 && number === 5) {
    return type === "CREDIT_LIMIT" ? "5-hour quota" : "5-hour prompt pool";
  }
  if (isTokenOrCreditLimit(type) && unit === 6) return "Weekly quota";
  if (type === "TOKENS_LIMIT") return "Token quota";
  if (type === "CREDIT_LIMIT") return "Credit quota";
  return "Quota";
}

function coherentCounters(obj: Record<string, unknown>): { used: number; total: number } | null {
  const total = numberValue(obj.usage);
  if (total === null || total <= 0) return null;
  let used = numberValue(obj.currentValue);
  if (used === null) {
    const remaining = numberValue(obj.remaining);
    if (remaining !== null && remaining >= 0 && remaining <= total) used = total - remaining;
  }
  if (used === null || used < 0) return null;
  return { used, total };
}

function limitDetail(obj: Record<string, unknown>): string | undefined {
  const counters = coherentCounters(obj);
  if (!counters) return undefined;
  const unitLabel = nullableString(obj.type) === "CREDIT_LIMIT" ? "credits" : "calls";
  return `${formatCount(counters.used)} / ${formatCount(counters.total)} ${unitLabel}`;
}

function formatCount(value: number): string {
  return Math.max(0, Math.floor(value)).toLocaleString("en-US");
}

function planLevel(data: Record<string, unknown>): string | null {
  const level = nullableString(data.level);
  if (!level) return null;
  return `GLM Coding ${level.charAt(0).toUpperCase()}${level.slice(1).toLowerCase()}`;
}

function limitUtilization(obj: Record<string, unknown>): number | null {
  const counters = coherentCounters(obj);
  if (counters) {
    return clampPercent((counters.used / counters.total) * FULL_PERCENT);
  }
  const percentage = numberValue(obj.percentage);
  if (percentage !== null) return clampPercent(percentage);
  const remaining = numberValue(obj.remaining);
  const total = numberValue(obj.usage) ?? numberValue(obj.number);
  if (remaining === null || total === null || total <= 0 || remaining < 0 || remaining > total) {
    return null;
  }
  return FULL_PERCENT - clampPercent((remaining / total) * FULL_PERCENT);
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(FULL_PERCENT, value));
}

function resetIso(value: unknown): string | null {
  const ms = numberValue(value);
  if (ms === null || ms <= 0) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
