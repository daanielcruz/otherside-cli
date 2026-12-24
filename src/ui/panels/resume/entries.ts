import { flattenLine, type SessionSummary, summarizeSession } from "@/engine/session/listing.ts";
import { LITE_READ_BYTES } from "@/engine/session/lite.ts";
import type { SessionCwdFilter, SessionFileStat } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import {
  type SessionRegistryEntry,
  sessionHeldElsewhere,
  sessionHolderName,
} from "@/engine/session/registry.ts";

export function clip(value: string, max: number): string {
  const flat = flattenLine(value);
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export const ENRICH_BATCH_COUNT = 50;
export const LABEL_CLIP_CHARS = 90;
export interface SessionEntryBase {
  id: string;
  path: string;
  updatedAt: number;
  sizeBytes: number;
  slugMatched: boolean;
}

export interface LiteSessionEntry extends SessionEntryBase {
  phase: "lite";
}

export interface EnrichedSessionEntry extends SessionEntryBase {
  phase: "enriched";
  title: string | null;
  preview: string;
  cwd: string | null;
  branch: string | null;
  /** Another running process that holds the session open. */
  holder: SessionRegistryEntry | null;
  archived: boolean;
  importedFrom: string | null;
}

export type SessionEntry = LiteSessionEntry | EnrichedSessionEntry;

export function liteEntryFrom(stat: SessionFileStat): LiteSessionEntry {
  return {
    phase: "lite",
    id: stat.id,
    path: stat.path,
    updatedAt: stat.mtime,
    sizeBytes: stat.sizeBytes,
    slugMatched: stat.slugMatched,
  };
}

export interface EnrichSliceInput {
  rows: SessionFileStat[];
  startIndex: number;
  filter: SessionCwdFilter | undefined;
  onFlush: (outcomes: EnrichOutcome[]) => void;
}

export interface EnrichOutcome {
  path: string;
  entry: EnrichedSessionEntry | null;
}

export const ENRICH_FIRST_FLUSH_COUNT = 8;
export const ENRICH_FLUSH_INTERVAL_MS = 50;

export async function enrichSlice(input: EnrichSliceInput): Promise<number> {
  const buffer = Buffer.alloc(LITE_READ_BYTES);
  let pending: EnrichOutcome[] = [];
  let flushed = false;
  let lastFlush = Date.now();
  let produced = 0;
  let index = input.startIndex;
  while (index < input.rows.length && produced < ENRICH_BATCH_COUNT) {
    const row = input.rows[index];
    index += 1;
    if (!row) continue;
    const summary = await summarizeSession({ row, filter: input.filter, buffer });
    const entry = summary === undefined ? null : enrichedEntryFrom(summary);
    pending.push({ path: row.path, entry });
    if (entry !== null) produced += 1;
    const firstFlushDue = !flushed && pending.length >= ENRICH_FIRST_FLUSH_COUNT;
    if (firstFlushDue || Date.now() - lastFlush >= ENRICH_FLUSH_INTERVAL_MS) {
      input.onFlush(pending);
      pending = [];
      flushed = true;
      lastFlush = Date.now();
    }
  }
  if (pending.length > 0) input.onFlush(pending);
  return index;
}

function enrichedEntryFrom(summary: SessionSummary): EnrichedSessionEntry {
  return {
    phase: "enriched",
    id: summary.stat.id,
    path: summary.stat.path,
    updatedAt: summary.stat.mtime,
    sizeBytes: summary.stat.sizeBytes,
    slugMatched: summary.stat.slugMatched,
    title: summary.title,
    preview: summary.readable ? (summary.preview ?? "<no messages>") : "<unreadable>",
    cwd: summary.cwd,
    branch: summary.branch,
    holder: sessionHeldElsewhere(summary.stat.id),
    archived: summary.archived,
    importedFrom: summary.importedFrom,
  };
}

export function mergeStatRows(prev: SessionEntry[], rows: SessionFileStat[]): SessionEntry[] {
  const byPath = new Map<string, SessionEntry>();
  for (const entry of prev) byPath.set(entry.path, entry);
  const next: SessionEntry[] = [];
  for (const row of rows) {
    const existing = byPath.get(row.path);
    if (existing) {
      if (existing.phase === "enriched") next.push(existing);
      else next.push({ ...existing, updatedAt: row.mtime, sizeBytes: row.sizeBytes });
    } else {
      next.push(liteEntryFrom(row));
    }
  }
  return next;
}

export function applyOutcomes(prev: SessionEntry[], outcomes: EnrichOutcome[]): SessionEntry[] {
  const byPath = new Map<string, EnrichedSessionEntry | null>();
  for (const outcome of outcomes) byPath.set(outcome.path, outcome.entry);
  const next: SessionEntry[] = [];
  for (const entry of prev) {
    if (!byPath.has(entry.path)) {
      next.push(entry);
      continue;
    }
    const enriched = byPath.get(entry.path);
    if (enriched) next.push(enriched);
  }
  return next;
}

export function isListedEntry(entry: SessionEntry): boolean {
  return entry.slugMatched || entry.phase === "enriched";
}

export function searchTextFor(entry: SessionEntry): string {
  if (entry.phase === "lite") return "";
  return `${entry.title ?? ""} ${entry.preview} ${entry.branch ?? ""}`;
}

export function labelFor(entry: SessionEntry): string {
  if (entry.phase === "lite") return entry.id;
  return entry.title ?? (entry.preview.length > 0 ? entry.preview : entry.id);
}

export function formatRelative(ts: number, now = Date.now()): string {
  const seconds = Math.floor(Math.max(0, now - ts) / 1_000);
  if (seconds < 60) return relativeUnit(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return relativeUnit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return relativeUnit(hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 7) return relativeUnit(days, "day");
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return relativeUnit(weeks, "week");
  const months = Math.floor(days / 30);
  if (months < 12) return relativeUnit(months, "month");
  return relativeUnit(Math.floor(months / 12), "year");
}

function relativeUnit(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
}

export const ROWS_PER_SESSION = 3;

export function formatSessionSize(sizeBytes: number): string {
  const kibibytes = sizeBytes / 1_024;
  if (kibibytes < 1) return `${sizeBytes} bytes`;
  if (kibibytes < 1_024) return `${trimDecimal(kibibytes)}KB`;
  const mebibytes = kibibytes / 1_024;
  if (mebibytes < 1_024) return `${trimDecimal(mebibytes)}MB`;
  return `${trimDecimal(mebibytes / 1_024)}GB`;
}

function trimDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

/**
 * Time first, then what the user must know before opening it (held elsewhere,
 * archived, imported), then branch and size, which a narrow row can lose.
 */
export function metaTextFor(entry: SessionEntry, now = Date.now()): string {
  const parts = [formatRelative(entry.updatedAt, now)];
  if (entry.phase === "enriched" && entry.holder !== null)
    parts.push(`open in ${sessionHolderName(entry.holder)}`);
  if (entry.phase === "enriched" && entry.archived) parts.push("archived");
  if (entry.phase === "enriched" && entry.importedFrom !== null)
    parts.push(`imported from ${entry.importedFrom}`);
  const branch = entry.phase === "enriched" ? (entry.branch ?? "HEAD") : "HEAD";
  parts.push(branch, formatSessionSize(entry.sizeBytes));
  return parts.join(" · ");
}

export function isArchivedEntry(entry: SessionEntry): boolean {
  return entry.phase === "enriched" && entry.archived;
}

export interface PreviewLine {
  key: number;
  role: "user" | "assistant";
  text: string;
}

export interface PreviewState {
  id: string;
  updatedAt: number;
  lines: PreviewLine[];
  loading: boolean;
  error?: string;
}

export function previewLinesFromRecords(records: SessionRecord[]): PreviewLine[] {
  const out: PreviewLine[] = [];
  for (const record of records) {
    if (record.type === "user_message") {
      const text = record.content.trim();
      if (text.length === 0 || text.startsWith("<")) continue;
      out.push({ key: out.length, role: "user", text });
    } else if (record.type === "assistant_message") {
      const text = record.content.trim();
      if (text.length === 0) continue;
      out.push({ key: out.length, role: "assistant", text });
    }
  }
  return out;
}
