import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { quotaCacheRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

/**
 * Cross-process quota cache: the in-process refresh gate only dedupes a single
 * session's own polling, but several concurrent CLI sessions each hold their
 * own gate and would each poll a provider's usage API on their own cadence.
 * Persisting the last observation per provider lets any process adopt a
 * sibling's fresh result instead of fetching again — N sessions no longer
 * N-times the request volume. The payload contains only quota windows, never
 * credential material.
 */

const QUOTA_CACHE_VERSION = 2;

export type SharedQuotaRecord = {
  accountFingerprint: string;
  lastSuccessAtEpochMs: number | null;
  lastErrorAtEpochMs: number | null;
  lastError: string | null;
  data: unknown;
};

interface QuotaCacheMemo {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  record: SharedQuotaRecord | null;
}

const recordsByPath = new Map<string, QuotaCacheMemo>();

export function readSharedQuotaRecord(
  provider: ProviderId,
  accountFingerprint: string,
): SharedQuotaRecord | null {
  const path = quotaCachePath(provider, accountFingerprint);
  try {
    const { mtimeMs, ctimeMs, size } = statSync(path);
    const memo = recordsByPath.get(path);
    if (memo?.mtimeMs === mtimeMs && memo.ctimeMs === ctimeMs && memo.size === size) {
      return memo.record;
    }
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    let record: SharedQuotaRecord | null = null;
    if (
      value !== null &&
      typeof value === "object" &&
      "version" in value &&
      value.version === QUOTA_CACHE_VERSION &&
      "accountFingerprint" in value &&
      typeof value.accountFingerprint === "string"
    ) {
      const raw = value as Record<string, unknown>;
      record = {
        accountFingerprint: value.accountFingerprint,
        lastSuccessAtEpochMs: numberOrNull(raw.lastSuccessAtEpochMs),
        lastErrorAtEpochMs: numberOrNull(raw.lastErrorAtEpochMs),
        lastError: typeof raw.lastError === "string" ? raw.lastError : null,
        data: raw.data ?? null,
      };
    }
    recordsByPath.set(path, { mtimeMs, ctimeMs, size, record });
    return record;
  } catch {
    recordsByPath.delete(path);
    return null;
  }
}

export function writeSharedQuotaRecord(provider: ProviderId, record: SharedQuotaRecord): void {
  const path = quotaCachePath(provider, record.accountFingerprint);
  try {
    mkdirSync(dirname(path), { recursive: true });
    withFileLockSync(path, () => {
      const existing = readSharedQuotaRecord(provider, record.accountFingerprint);
      if (
        existing?.accountFingerprint === record.accountFingerprint &&
        (existing.lastSuccessAtEpochMs ?? -Infinity) > (record.lastSuccessAtEpochMs ?? -Infinity)
      )
        return;
      atomicWriteFileSync(path, serialize(record), 0o600);
      recordsByPath.delete(path);
    });
  } catch {}
}

/** A failed fetch stamps the shared error so peer processes back off too. */
export function writeSharedQuotaError(
  provider: ProviderId,
  accountFingerprint: string,
  lastErrorAtEpochMs: number,
  lastError: string,
): void {
  const path = quotaCachePath(provider, accountFingerprint);
  try {
    mkdirSync(dirname(path), { recursive: true });
    withFileLockSync(path, () => {
      const cached = readSharedQuotaRecord(provider, accountFingerprint);
      const existing = cached?.accountFingerprint === accountFingerprint ? cached : null;
      if (
        Math.max(
          existing?.lastSuccessAtEpochMs ?? -Infinity,
          existing?.lastErrorAtEpochMs ?? -Infinity,
        ) > lastErrorAtEpochMs
      )
        return;
      atomicWriteFileSync(
        path,
        serialize({
          accountFingerprint,
          lastSuccessAtEpochMs: existing?.lastSuccessAtEpochMs ?? null,
          lastErrorAtEpochMs,
          lastError,
          data: existing?.data ?? null,
        }),
        0o600,
      );
      recordsByPath.delete(path);
    });
  } catch {}
}

export function deleteSharedQuotaRecord(provider: ProviderId, accountFingerprint: string): void {
  const path = quotaCachePath(provider, accountFingerprint);
  recordsByPath.delete(path);
  try {
    rmSync(path, { force: true });
  } catch {}
}

function quotaCachePath(provider: ProviderId, accountFingerprint: string): string {
  const account = createHash("sha256").update(accountFingerprint).digest("hex");
  return join(quotaCacheRoot(), `${encodeURIComponent(provider)}-${account}.json`);
}

function serialize(record: SharedQuotaRecord): string {
  return `${JSON.stringify(
    {
      version: QUOTA_CACHE_VERSION,
      accountFingerprint: record.accountFingerprint,
      lastSuccessAtEpochMs: record.lastSuccessAtEpochMs,
      lastErrorAtEpochMs: record.lastErrorAtEpochMs,
      lastError: record.lastError,
      data: record.data ?? null,
    },
    null,
    2,
  )}\n`;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
