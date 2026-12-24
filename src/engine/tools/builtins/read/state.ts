import { realpathSync, statSync } from "node:fs";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const READ_STATE_MAX_ENTRIES = 100;
const READ_STATE_MAX_BYTES = 25 * 1024 * 1024;

/** A run of a file's lines: the first one, counted from 1, and the most it can hold; to the end without one. */
export interface LineRange {
  startLine: number;
  limit?: number;
}

/** What the conversation has seen of one file, and when the file looked like that. */
export interface ReadStateEntry {
  /** Modification time of the file when the view was taken. */
  timestamp: number;
  content: string;
  /** First line of the view, counted from 1; unset when the view was not a line range. */
  startLine?: number;
  /** Most lines the view could hold; unset when nothing capped it. */
  limit?: number;
  /** The view was cut short before its range ended, so the file does not count as read. */
  partialView?: boolean;
  /** The view's text never reached the model whole, so a repeat read cannot be answered from it. */
  notInContext?: boolean;
}

/** A view about to be recorded; its timestamp is the file's modification time now. */
export type FileView = Omit<ReadStateEntry, "timestamp">;

export const MAIN_SCOPE = "main";

const READ_STATE = new Map<string, Map<string, ReadStateEntry>>();

export function readScopeKey(ctx: RequestContext): string {
  if (typeof ctx.parentThreadId === "string" && ctx.parentThreadId.length > 0) {
    // Each agent owns its read state so a completed agent's bucket can be
    // released at its lifecycle boundary and concurrent agents never evict
    // each other's entries. A child ctx without an owner id keeps the shared
    // per-session bucket, which session finalize clears.
    return ctx.agentOwnerId ?? ctx.sessionId;
  }
  return MAIN_SCOPE;
}

function getScopeBucket(scope: string): Map<string, ReadStateEntry> {
  let bucket = READ_STATE.get(scope);
  if (bucket === undefined) {
    bucket = new Map<string, ReadStateEntry>();
    READ_STATE.set(scope, bucket);
  }
  return bucket;
}

function setReadState(scope: string, key: string, entry: ReadStateEntry): void {
  const bucket = getScopeBucket(scope);
  bucket.delete(key);
  bucket.set(key, entry);
  evictReadStateOverflow(bucket);
}

function evictReadStateOverflow(bucket: Map<string, ReadStateEntry>): void {
  let bytes = readStateBytes(bucket);
  while (bucket.size > READ_STATE_MAX_ENTRIES || bytes > READ_STATE_MAX_BYTES) {
    const oldest = bucket.keys().next().value;
    if (oldest === undefined) break;
    const entry = bucket.get(oldest);
    bucket.delete(oldest);
    bytes -= entry ? readStateEntryBytes(entry) : 0;
  }
}

function readStateBytes(bucket: Map<string, ReadStateEntry>): number {
  let total = 0;
  for (const entry of bucket.values()) total += readStateEntryBytes(entry);
  return total;
}

function readStateEntryBytes(entry: ReadStateEntry): number {
  return Buffer.byteLength(entry.content);
}

function canonicalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The file's modification time in milliseconds, or undefined when it cannot be read. */
export function fileModifiedAt(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

function lineCount(content: string): number {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

/**
 * Whether the view held the whole file: it began at the top, was not cut short,
 * and ended before its line cap did.
 */
export function coversWholeFile(entry: ReadStateEntry): boolean {
  if (entry.partialView === true || (entry.startLine ?? 1) > 1) return false;
  return entry.limit === undefined || lineCount(entry.content) < entry.limit;
}

/** Whether the file changed since the view: modified on disk, and not still the text a whole view saw. */
export function changedSinceView(
  entry: ReadStateEntry,
  path: string,
  currentContent: string,
): boolean {
  const modifiedAt = fileModifiedAt(path) ?? entry.timestamp;
  if (modifiedAt <= entry.timestamp) return false;
  return !(coversWholeFile(entry) && entry.content === currentContent);
}

export function recordFileView(scope: string, path: string, view: FileView): void {
  setReadState(scope, canonicalize(path), {
    ...view,
    timestamp: fileModifiedAt(path) ?? Date.now(),
  });
}

/** Records a view of the whole file, not a line range of it. */
export function readSetInsert(scope: string, path: string, content = ""): void {
  recordFileView(scope, path, { content });
}

export function readSetContains(scope: string, path: string): boolean {
  return READ_STATE.get(scope)?.has(canonicalize(path)) ?? false;
}

export function readState(scope: string, path: string): ReadStateEntry | undefined {
  return READ_STATE.get(scope)?.get(canonicalize(path));
}

export function updateReadState(scope: string, path: string, content: string): void {
  recordFileView(scope, path, { content });
}

/** Records a view the model already holds, dated when it was taken. */
export function restoreReadState(scope: string, path: string, entry: ReadStateEntry): void {
  setReadState(scope, canonicalize(path), entry);
}

/** Gives a scope its own copy of another scope's views, as they stand now. */
export function copyReadState(fromScope: string, toScope: string): void {
  const source = READ_STATE.get(fromScope);
  if (source === undefined || source.size === 0) return;
  const target = getScopeBucket(toScope);
  for (const [key, entry] of source) {
    target.delete(key);
    target.set(key, { ...entry });
  }
  evictReadStateOverflow(target);
}

export function readSetClear(scope: string): void {
  READ_STATE.get(scope)?.clear();
}

export function readSetClearExcept(scope: string, paths: string[]): void {
  const bucket = READ_STATE.get(scope);
  if (bucket === undefined) return;
  const keep = new Set(paths.map((path) => canonicalize(path)));
  for (const key of [...bucket.keys()]) {
    if (!keep.has(key)) bucket.delete(key);
  }
}

export function readSetEntries(scope: string): { path: string; mtime: number }[] {
  const out: { path: string; mtime: number }[] = [];
  const bucket = READ_STATE.get(scope);
  if (bucket === undefined) return out;
  for (const [path, entry] of bucket) {
    out.push({ path, mtime: entry.timestamp });
  }
  return out;
}

export function clearReadStateForScope(scope: string): void {
  READ_STATE.delete(scope);
}
