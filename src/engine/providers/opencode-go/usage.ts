import type { QuotaSubject } from "@/engine/accounts/quota-account.ts";
import { type SessionSignIn, STANDARD_SIGN_IN } from "@/engine/accounts/session-sign-in.ts";
import { usageFetchSignal } from "@/engine/providers/_shared/usage-fetch.ts";
import {
  currentOpenCodeGoSigning,
  forceRefreshTokens,
} from "@/engine/providers/opencode-go/auth.ts";
import { usageUrl, userAgent } from "@/engine/providers/opencode-go/fingerprint.ts";
import {
  applyPlanQuotaWarning,
  type PlanQuotaData,
  type PlanQuotaWindow,
} from "@/engine/session/usage/plan-quota.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const FULL_PERCENT = 100;

const USAGE_WINDOWS = [
  { key: "rolling", label: "5-hour rolling" },
  { key: "weekly", label: "Weekly" },
  { key: "monthly", label: "Monthly" },
] as const;

export async function fetchOpenCodeGoUsage(
  signIn: SessionSignIn = STANDARD_SIGN_IN,
): Promise<PlanQuotaData | null> {
  const signing = await currentOpenCodeGoSigning(signIn);
  const url = usageUrl();

  const send = (token: string): Promise<Response> =>
    fetch(url, {
      ...signing.connection,
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": userAgent(),
      },
      signal: usageFetchSignal(),
    });

  let response = await send(signing.bearerToken);
  if (response.status === 401 && signing.isOAuth) {
    const refreshed = await forceRefreshTokens(signing.priorTokens, signing.signIn).catch(
      () => null,
    );
    if (refreshed && refreshed.accessToken !== signing.bearerToken) {
      response = await send(refreshed.accessToken);
    }
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${truncateEllipsis(text, 240)}`);
  }
  const payload: unknown = await response.json();
  return parseOpenCodeGoUsagePayload(payload);
}

export function applyOpenCodeGoQuotaWarning(
  usage: PlanQuotaData | null,
  subject: QuotaSubject = "opencode-go",
): void {
  applyPlanQuotaWarning(subject, usage, "OpenCode Go");
}

export function parseOpenCodeGoUsagePayload(value: unknown): PlanQuotaData | null {
  if (!isRecord(value)) return null;
  const usage = isRecord(value.usage) ? value.usage : null;
  if (!usage) return null;

  const windows: PlanQuotaWindow[] = [];
  for (const { key, label } of USAGE_WINDOWS) {
    const entry = usage[key];
    if (!isRecord(entry)) continue;
    const window = toQuotaWindow(label, entry);
    if (window) windows.push(window);
  }
  if (windows.length === 0) return null;
  return { level: "OpenCode Go", windows };
}

function toQuotaWindow(label: string, entry: Record<string, unknown>): PlanQuotaWindow | null {
  const percent = numberValue(entry.percent);
  const status = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
  const utilization =
    percent !== null ? clampPercent(percent) : status === "rate-limited" ? FULL_PERCENT : null;
  if (utilization === null) return null;
  const resetsAt = isoString(entry.resetsAt);
  const detail = status === "rate-limited" ? "Rate limited" : undefined;
  return {
    label,
    limit: { utilization, resetsAt },
    ...(detail ? { detail } : {}),
  };
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(FULL_PERCENT, value));
}

function isoString(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
