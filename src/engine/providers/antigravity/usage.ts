import type { QuotaSubject } from "@/engine/accounts/quota-account.ts";
import { parseWireError } from "@/engine/providers/_shared/error-wire.ts";
import { usageFetchSignal } from "@/engine/providers/_shared/usage-fetch.ts";
import {
  CODE_ASSIST_METADATA,
  currentTokens,
  LOAD_CODE_ASSIST_PATH,
  resolveProjectId,
} from "@/engine/providers/antigravity/auth.ts";
import { backendHost } from "@/engine/providers/antigravity/fingerprint.ts";
import { callCodeAssist, replyJson } from "@/engine/providers/antigravity/rpc.ts";
import { refreshProviderQuota } from "@/engine/providers/quota-refresh.ts";
import {
  applyScopedQuotaWarnings,
  type ScopedQuotaCandidate,
} from "@/engine/session/usage/quota-warning.ts";
import { loadConfig } from "@/kernel/config/config.ts";
import { clamp } from "@/kernel/std/math.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { AccountVerificationError } from "@/kernel/std/types/error-meta.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const RETRIEVE_QUOTA_SUMMARY_PATH = "/v1internal:retrieveUserQuotaSummary";
const GOOGLE_ONE_CREDIT_TYPE = "GOOGLE_ONE_AI";
const PERCENT = 100;

export interface AntigravityQuotaBucket {
  bucketId: string;
  displayName: string;
  remainingFraction: number | null;
  utilization: number | null;
  resetsAt: string | null;
}

export interface AntigravityQuotaGroup {
  displayName: string;
  description: string;
  buckets: AntigravityQuotaBucket[];
}

export interface AntigravityUsage {
  groups: AntigravityQuotaGroup[];
  /**
   * Google One AI credit balance. A number (including 0 = known exhausted)
   * exists only when the eligibility response carried an explicit
   * GOOGLE_ONE_AI row with a valid amount; anything missing or malformed is
   * absent/null (unknown), never zero, and so is a balance not read because
   * the account does not spend its credits. Display-only: credits do not gate
   * routing.
   */
  creditBalance?: number | null;
}

export async function fetchAntigravityUsage(): Promise<AntigravityUsage | null> {
  const tokens = await currentTokens();
  const project = await resolveProjectId(tokens);
  // The credit balance is read only for an account that spends its Google One AI credits.
  const readsCredits = (await loadConfig()).antigravityGoogleOneAi === true;
  const [resp, creditBalance] = await Promise.all([
    callCodeAssist({
      url: `${backendHost()}${RETRIEVE_QUOTA_SUMMARY_PATH}`,
      accessToken: tokens.accessToken,
      body: { project },
      signal: usageFetchSignal(),
    }),
    readsCredits ? fetchGoogleOneCredits(tokens.accessToken) : null,
  ]);
  if (!resp.ok) {
    const parsed = parseWireError(resp.text);
    // The page that verifies the account is longer than any excerpt of the body.
    if (parsed.verificationUrl) {
      throw new AccountVerificationError({
        provider: "antigravity",
        reason: parsed.message,
        verificationUrl: parsed.verificationUrl,
      });
    }
    throw new Error(`HTTP ${resp.status}: ${truncateEllipsis(resp.text, 240)}`);
  }
  const summary = parseQuotaSummary(replyJson(resp));
  if (!summary) return creditBalance === null ? null : { groups: [], creditBalance };
  return { ...summary, creditBalance };
}

/**
 * Credit-balance failures never fail the quota summary: any transport or
 * shape problem resolves to null (unknown balance).
 */
async function fetchGoogleOneCredits(accessToken: string): Promise<number | null> {
  try {
    const resp = await callCodeAssist({
      url: `${backendHost()}${LOAD_CODE_ASSIST_PATH}`,
      accessToken,
      body: { metadata: CODE_ASSIST_METADATA },
      signal: usageFetchSignal(),
    });
    if (!resp.ok) return null;
    return parseGoogleOneCredits(replyJson(resp));
  } catch {
    return null;
  }
}

export function parseGoogleOneCredits(value: unknown): number | null {
  if (!isRecord(value) || !isRecord(value.paidTier)) return null;
  const rows = value.paidTier.availableCredits;
  if (!Array.isArray(rows)) return null;
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    if (raw.creditType !== GOOGLE_ONE_CREDIT_TYPE) continue;
    return creditAmount(raw.creditAmount);
  }
  return null;
}

// int64 wire amounts arrive as canonical protobuf-JSON decimal strings.
function creditAmount(value: unknown): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function parseQuotaSummary(value: unknown): AntigravityUsage | null {
  const root = isRecord(value) ? value : null;
  if (!root || !Array.isArray(root.groups)) return null;
  const groups: AntigravityQuotaGroup[] = [];
  for (const raw of root.groups) {
    const group = groupFromEntry(raw);
    if (group && group.buckets.length > 0) groups.push(group);
  }
  return groups.length > 0 ? { groups } : null;
}

function groupFromEntry(value: unknown): AntigravityQuotaGroup | null {
  if (!isRecord(value)) return null;
  const displayName = stringValue(value.displayName);
  if (!displayName) return null;
  const rawBuckets = Array.isArray(value.buckets) ? value.buckets : [];
  const buckets: AntigravityQuotaBucket[] = [];
  for (const raw of rawBuckets) {
    const bucket = bucketFromEntry(raw);
    if (bucket) buckets.push(bucket);
  }
  return {
    displayName,
    description: stringValue(value.description) ?? "",
    buckets,
  };
}

function bucketFromEntry(value: unknown): AntigravityQuotaBucket | null {
  if (!isRecord(value)) return null;
  const displayName = stringValue(value.displayName);
  if (!displayName) return null;
  const remainingRaw = numberValue(value.remainingFraction);
  const remainingFraction = remainingRaw === null ? null : clamp(remainingRaw, 0, 1);
  return {
    bucketId: stringValue(value.bucketId) ?? displayName,
    displayName,
    remainingFraction,
    utilization: remainingFraction === null ? null : (1 - remainingFraction) * PERCENT,
    resetsAt: stringValue(value.resetTime),
  };
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function numberValue(value: unknown): number | null {
  if (!value && value !== 0) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

type AntigravityFamily = "claude-gpt" | "gemini";

/** Antigravity has exactly two model families, both always represented for routing purposes. */
function familyForGroup(displayName: string): AntigravityFamily {
  const name = displayName.toUpperCase();
  return name.includes("CLAUDE") || name.includes("GPT") ? "claude-gpt" : "gemini";
}

// A refresh asked for within this long of the last one reuses its result.
const QUOTA_REFRESH_FLOOR_MS = 60_000;

/** Refreshes the quota both model families share, at most once per refresh floor. */
export async function refreshAntigravityQuotaWarning(): Promise<void> {
  await refreshProviderQuota("antigravity", { maxAgeMs: QUOTA_REFRESH_FLOOR_MS });
}

/**
 * One fetch groups every bucket by model family and atomically replaces
 * BOTH family scopes ("claude-gpt", "gemini") that are represented in this
 * payload — a family absent from the payload is dropped, not left stale.
 */
export function applyAntigravityQuotaWarning(
  usage: AntigravityUsage | null,
  subject: QuotaSubject = "antigravity",
): void {
  if (!usage) {
    applyScopedQuotaWarnings(subject, []);
    return;
  }

  const tightestByFamily = new Map<
    AntigravityFamily,
    { group: AntigravityQuotaGroup; bucket: AntigravityQuotaBucket; utilizationPct: number }
  >();
  for (const group of usage.groups) {
    const family = familyForGroup(group.displayName);
    for (const bucket of group.buckets) {
      if (bucket.utilization === null) continue;
      const current = tightestByFamily.get(family);
      if (!current || bucket.utilization > current.utilizationPct) {
        tightestByFamily.set(family, { group, bucket, utilizationPct: bucket.utilization });
      }
    }
  }

  const scopes: ScopedQuotaCandidate[] = [];
  for (const [family, { group, bucket, utilizationPct }] of tightestByFamily) {
    const label = `Antigravity ${group.displayName} · ${bucket.displayName} limit`;
    scopes.push({
      scopeKey: family,
      displayLabel: label,
      applicability: { type: "family", id: family },
      label,
      utilization: utilizationPct,
      utilizationPct,
      resetsAt: bucket.resetsAt,
      trackingStatus: "tracked",
    });
  }
  applyScopedQuotaWarnings(subject, scopes);
}
