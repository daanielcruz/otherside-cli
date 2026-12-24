import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pricingFor } from "@/engine/contract/pricing.ts";
import type { SessionFileRef } from "@/engine/session/paths.ts";
import { recordsFromParsedLine } from "@/engine/session/record/index.ts";
import { ownSpendSessionFiles } from "@/engine/session/usage/own-spend-files.ts";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { statsCachePath } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import {
  isProviderId,
  type ProviderId,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { costFor } from "./pricing.ts";
import { type ParsedUsageLine, usageLineChunks } from "./scan.ts";
import {
  type RecordedSpend,
  recordedSpend,
  STATS_CACHE_VERSION,
  TAIL_UUID_WINDOW,
} from "./store.ts";

export interface UsageHistoryTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Every output token, reasoning included. */
  output: number;
  /** The share of `output` the provider reported as reasoning. */
  reasoning: number;
}

export interface UsageHistoryRow {
  hourStart: string;
  provider: string;
  providerName: string;
  model: string;
  sessionId: string;
  requests: number;
  tokens: UsageHistoryTokens;
  costUsd: number | null;
}

export interface UsageHistory {
  rows: UsageHistoryRow[];
  /** False while session files changed since the last fold are still being read. */
  complete: boolean;
}

/** Epoch milliseconds; a row belongs to the range when its hour starts in `[since, until)`. */
export interface UsageHistoryRange {
  since: number;
  until: number;
}

interface HourTotals {
  hourMs: number;
  provider: string;
  model: string;
  requests: number;
  tokens: UsageHistoryTokens;
}

interface FileFold {
  sessionId: string;
  /** Size and mtime the file had when its fold last reached the end, or -1 while it has not. */
  size: number;
  mtime: number;
  foldedBytes: number;
  /** Inode and hash of the bytes just before `foldedBytes`; a mismatch means the file was cut or rewritten. */
  check: string;
  tailUuids: string[];
  /** Time of the last timed record folded, given to a following record that carries none; before any, the file's mtime is. */
  lastTimeMs: number | null;
  hours: Map<string, HourTotals>;
}

const HISTORY_CACHE_VERSION = 1;
const HOUR_MS = 3_600_000;
const CHECK_WINDOW_BYTES = 1024;
const ANSWER_WITHIN_MS = 250;
const SAVE_EVERY_MS = 2_000;
/** Providers whose reported output leaves reasoning out; history adds it back so output is whole. */
const REASONING_BESIDE_OUTPUT: ReadonlySet<string> = new Set<ProviderId>(["antigravity"]);

function usageHistoryCachePath(): string {
  return join(dirname(statsCachePath()), "history-cache.json");
}

/**
 * Hourly spend per provider, model and session, folded from the session files.
 * Each file is folded once and then only past the offset already read; a file
 * that was cut or rewritten is folded again from its start. A read answers within
 * a short wait and leaves a longer fold running, reporting `complete: false`.
 */
export class UsageHistoryFold {
  private files = new Map<string, FileFold>();
  private cachePath: string | null = null;
  private pass: Promise<void> | null = null;
  private unfolded = 0;
  private dirty = false;
  private savedAt = 0;

  constructor(
    private readonly answerBy: () => Promise<unknown> = () => Bun.sleep(ANSWER_WITHIN_MS),
  ) {}

  async read(range: UsageHistoryRange): Promise<UsageHistory> {
    await Promise.race([this.refresh(), this.answerBy()]);
    return { rows: this.rows(range), complete: this.unfolded === 0 };
  }

  /** Resolves when the fold running now, if any, has read every file. */
  async settled(): Promise<void> {
    await this.pass;
  }

  private refresh(): Promise<void> {
    this.pass ??= this.foldChangedFiles().finally(() => {
      this.pass = null;
    });
    return this.pass;
  }

  private async foldChangedFiles(): Promise<void> {
    const cachePath = usageHistoryCachePath();
    if (cachePath !== this.cachePath) {
      this.files = loadHistoryCache(cachePath);
      this.cachePath = cachePath;
      this.dirty = false;
    }
    const refs = ownSpendSessionFiles();
    const listed = new Set(refs.map((ref) => ref.path));
    for (const path of this.files.keys()) {
      if (listed.has(path)) continue;
      this.files.delete(path);
      this.dirty = true;
    }
    const changed = refs
      .filter((ref) => {
        const fold = this.files.get(ref.path);
        return !fold || fold.size !== ref.size || fold.mtime !== ref.mtime;
      })
      .sort((a, b) => b.mtime - a.mtime);
    this.unfolded = changed.length;
    try {
      for (const ref of changed) {
        await this.foldFile(ref, cachePath);
        this.unfolded -= 1;
      }
    } finally {
      if (this.dirty) this.save(cachePath);
    }
  }

  private async foldFile(ref: SessionFileRef, cachePath: string): Promise<void> {
    const fold = extendableFold(ref, this.files.get(ref.path));
    const seen = new Set(fold.tailUuids);
    for (const chunk of usageLineChunks(ref.path, fold.foldedBytes)) {
      for (const line of chunk.lines) foldLine(fold, seen, line, ref.mtime);
      fold.foldedBytes = chunk.endOffset;
      fold.check = bytesCheck(ref.path, fold.foldedBytes);
      this.files.set(ref.path, fold);
      this.dirty = true;
      if (Date.now() - this.savedAt >= SAVE_EVERY_MS) this.save(cachePath);
      await new Promise((resume) => setImmediate(resume));
    }
    fold.size = ref.size;
    fold.mtime = ref.mtime;
    this.files.set(ref.path, fold);
    this.dirty = true;
  }

  private rows(range: UsageHistoryRange): UsageHistoryRow[] {
    const merged = new Map<string, UsageHistoryRow>();
    for (const fold of this.files.values()) {
      for (const hour of fold.hours.values()) {
        if (hour.hourMs < range.since || hour.hourMs >= range.until) continue;
        const key = `${hourKey(hour.hourMs, hour.provider, hour.model)}\u0000${fold.sessionId}`;
        const row = merged.get(key) ?? emptyRow(hour, fold.sessionId);
        row.requests += hour.requests;
        addTokens(row.tokens, hour.tokens);
        merged.set(key, row);
      }
    }
    return [...merged.values()].map(withCost).sort(compareRows);
  }

  private save(cachePath: string): void {
    this.savedAt = Date.now();
    this.dirty = false;
    try {
      mkdirSync(dirname(cachePath), { recursive: true });
      withFileLockSync(cachePath, () => {
        atomicWriteFileSync(cachePath, serializeHistoryCache(this.files), 0o600);
      });
    } catch {}
  }
}

const defaultFold = new UsageHistoryFold();

/** Hourly spend rows for the range, from the process-wide fold. */
export function usageHistory(range: UsageHistoryRange): Promise<UsageHistory> {
  return defaultFold.read(range);
}

function extendableFold(ref: SessionFileRef, cached: FileFold | undefined): FileFold {
  const extendable =
    cached !== undefined &&
    cached.foldedBytes > 0 &&
    ref.size >= cached.foldedBytes &&
    bytesCheck(ref.path, cached.foldedBytes) === cached.check;
  if (extendable) return { ...cached, size: -1 };
  return {
    sessionId: ref.id,
    size: -1,
    mtime: ref.mtime,
    foldedBytes: 0,
    check: "",
    tailUuids: [],
    lastTimeMs: null,
    hours: new Map(),
  };
}

function foldLine(
  fold: FileFold,
  seen: Set<string>,
  line: ParsedUsageLine,
  fileMtimeMs: number,
): void {
  if (line.uuid && seen.has(line.uuid)) return;
  for (const record of recordsFromParsedLine(line.obj)) {
    const spend = recordedSpend(record);
    if (!spend) continue;
    if (line.uuid) {
      seen.add(line.uuid);
      fold.tailUuids.push(line.uuid);
      if (fold.tailUuids.length > TAIL_UUID_WINDOW) fold.tailUuids.shift();
    }
    const timed = recordTime(record, line.obj);
    if (timed !== null) fold.lastTimeMs = timed;
    const at = timed ?? fold.lastTimeMs ?? fileMtimeMs;
    addSpend(fold.hours, Math.floor(at / HOUR_MS) * HOUR_MS, spend);
  }
}

// The reader stamps the read time on a line that carries none; such a record has no time of its own.
function recordTime(record: unknown, line: Record<string, unknown>): number | null {
  const ts = isRecord(record) ? record.ts : undefined;
  if (typeof ts !== "string") return null;
  const sidecar = line._os;
  const carried =
    line.timestamp === ts || line.ts === ts || (isRecord(sidecar) && sidecar.ts === ts);
  if (!carried) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function addSpend(hours: Map<string, HourTotals>, hourMs: number, spend: RecordedSpend): void {
  const tokens = historyTokens(spend);
  if (spend.requestCount === 0 && Object.values(tokens).every((value) => value === 0)) return;
  const key = hourKey(hourMs, spend.provider, spend.model);
  const current = hours.get(key) ?? {
    hourMs,
    provider: spend.provider,
    model: spend.model,
    requests: 0,
    tokens: emptyTokens(),
  };
  current.requests += spend.requestCount;
  addTokens(current.tokens, tokens);
  hours.set(key, current);
}

function historyTokens({ provider, totals }: RecordedSpend): UsageHistoryTokens {
  const reasoningBeside = REASONING_BESIDE_OUTPUT.has(provider);
  return {
    input: totals.inputTokens,
    cacheRead: totals.cacheReadInputTokens,
    cacheWrite: totals.cacheCreationInputTokens,
    output: totals.outputTokens + (reasoningBeside ? totals.thoughtTokens : 0),
    reasoning: totals.thoughtTokens,
  };
}

function hourKey(hourMs: number, provider: string, model: string): string {
  return `${hourMs}\u0000${provider}\u0000${model}`;
}

function emptyTokens(): UsageHistoryTokens {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
}

function addTokens(target: UsageHistoryTokens, source: UsageHistoryTokens): void {
  target.input += source.input;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.output += source.output;
  target.reasoning += source.reasoning;
}

function emptyRow(hour: HourTotals, sessionId: string): UsageHistoryRow {
  return {
    hourStart: new Date(hour.hourMs).toISOString(),
    provider: hour.provider,
    providerName: isProviderId(hour.provider) ? providerDisplayName(hour.provider) : hour.provider,
    model: hour.model,
    sessionId,
    requests: 0,
    tokens: emptyTokens(),
    costUsd: null,
  };
}

function withCost(row: UsageHistoryRow): UsageHistoryRow {
  const rates = isProviderId(row.provider) ? pricingFor(row.provider, row.model) : null;
  if (!rates) return row;
  const { input, output, cacheRead } = row.tokens;
  const cost = costFor(
    { inputTokens: input, outputTokens: output, cacheReadInputTokens: cacheRead },
    rates,
  );
  return { ...row, costUsd: cost.total };
}

function compareRows(a: UsageHistoryRow, b: UsageHistoryRow): number {
  return (
    a.hourStart.localeCompare(b.hourStart) ||
    a.provider.localeCompare(b.provider) ||
    a.model.localeCompare(b.model) ||
    a.sessionId.localeCompare(b.sessionId)
  );
}

function bytesCheck(path: string, end: number): string {
  const start = Math.max(0, end - CHECK_WINDOW_BYTES);
  const window = Buffer.alloc(end - start);
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return "";
  }
  try {
    const read = readSync(fd, window, 0, window.length, start);
    if (read !== window.length) return "";
    return `${fstatSync(fd).ino}:${Bun.hash(window).toString(36)}`;
  } finally {
    closeSync(fd);
  }
}

type CachedHour = [number, string, string, number, number, number, number, number, number];

interface CachedFile {
  sessionId: string;
  size: number;
  mtime: number;
  foldedBytes: number;
  check: string;
  tailUuids: string[];
  lastTimeMs: number | null;
  hours: CachedHour[];
}

function serializeHistoryCache(files: ReadonlyMap<string, FileFold>): string {
  const out: Record<string, CachedFile> = {};
  for (const [path, fold] of files) {
    out[path] = {
      sessionId: fold.sessionId,
      size: fold.size,
      mtime: fold.mtime,
      foldedBytes: fold.foldedBytes,
      check: fold.check,
      tailUuids: fold.tailUuids,
      lastTimeMs: fold.lastTimeMs,
      hours: [...fold.hours.values()].map(({ hourMs, provider, model, requests, tokens }) => [
        hourMs,
        provider,
        model,
        requests,
        tokens.input,
        tokens.cacheRead,
        tokens.cacheWrite,
        tokens.output,
        tokens.reasoning,
      ]),
    };
  }
  return `${JSON.stringify({ version: HISTORY_CACHE_VERSION, stampVersion: STATS_CACHE_VERSION, files: out })}\n`;
}

function loadHistoryCache(path: string): Map<string, FileFold> {
  const files = new Map<string, FileFold>();
  if (!existsSync(path)) return files;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return files;
  }
  if (!isRecord(raw) || raw.version !== HISTORY_CACHE_VERSION) return files;
  if (raw.stampVersion !== STATS_CACHE_VERSION || !isRecord(raw.files)) return files;
  for (const [filePath, value] of Object.entries(raw.files)) {
    const fold = cachedFold(value);
    if (fold) files.set(filePath, fold);
  }
  return files;
}

function cachedFold(value: unknown): FileFold | null {
  if (!isRecord(value) || typeof value.sessionId !== "string") return null;
  const { size, mtime, foldedBytes, check, lastTimeMs } = value;
  if (typeof size !== "number" || typeof mtime !== "number") return null;
  if (typeof foldedBytes !== "number" || foldedBytes < 0 || typeof check !== "string") return null;
  if (lastTimeMs !== null && typeof lastTimeMs !== "number") return null;
  if (!Array.isArray(value.tailUuids) || !Array.isArray(value.hours)) return null;
  const hours = new Map<string, HourTotals>();
  for (const entry of value.hours) {
    const hour = cachedHour(entry);
    if (!hour) return null;
    hours.set(hourKey(hour.hourMs, hour.provider, hour.model), hour);
  }
  return {
    sessionId: value.sessionId,
    size,
    mtime,
    foldedBytes,
    check,
    tailUuids: value.tailUuids.filter((uuid): uuid is string => typeof uuid === "string"),
    lastTimeMs,
    hours,
  };
}

function cachedHour(value: unknown): HourTotals | null {
  if (!Array.isArray(value) || value.length !== 9) return null;
  const [hourMs, provider, model, ...counts] = value;
  if (typeof hourMs !== "number" || typeof provider !== "string" || typeof model !== "string")
    return null;
  if (!counts.every((count) => typeof count === "number" && count >= 0)) return null;
  const [requests, input, cacheRead, cacheWrite, output, reasoning] = counts as number[];
  return {
    hourMs,
    provider,
    model,
    requests: requests ?? 0,
    tokens: {
      input: input ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      output: output ?? 0,
      reasoning: reasoning ?? 0,
    },
  };
}
