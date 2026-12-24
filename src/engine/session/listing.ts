import { existsSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type ImportedSessionMark, importedSessionMarks } from "@/engine/import/ledger.ts";
import { archivedFromHeadTail } from "@/engine/session/archive.ts";
import { lastClientFromHeadTail, type SessionLastClient } from "@/engine/session/last-client.ts";
import { LITE_READ_BYTES, readSessionLite, type SessionLite } from "@/engine/session/lite.ts";
import {
  listSessionFileStats,
  type SessionCwdFilter,
  type SessionFileStat,
  sessionCwdFilterFor,
} from "@/engine/session/paths.ts";
import {
  isMessageRecord,
  recordsFromParsedLine,
  type SessionRecord,
} from "@/engine/session/record/index.ts";
import { normalizeRecordRoute } from "@/engine/session/record/schema.ts";
import {
  isOwnEntry,
  isSessionAlive,
  liveSessionEntry,
  type SessionClient,
  type SessionRegistryEntry,
  type SessionStatus,
} from "@/engine/session/registry.ts";
import { displayTitleFrom, titlesFromHeadTail } from "@/engine/session/title/store.ts";
import { stampedWorktreeStateFrom } from "@/engine/session/worktree-persistence.ts";
import type { SessionWorktreeState } from "@/engine/session/worktree-state.ts";
import { canonicalizeCwd, gitAncestorRoot } from "@/kernel/std/fs/paths.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export function flattenLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

interface ParsedSessionLine {
  type?: string;
  cwd?: string;
  gitBranch?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  message?: { content?: string | Array<{ type?: string; text?: string }> };
  _os?: { type?: string; content?: string };
}

function firstUserText(line: ParsedSessionLine): string | null {
  const original = line._os;
  if (original?.type === "user_message" && original.content) return original.content;
  if (line.type !== "user") return null;
  const content = line.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (block.type === "text" && block.text) return block.text;
  }
  return null;
}

export interface SessionHeadScan {
  cwd: string | null;
  branch: string | null;
  preview: string | null;
}

export function scanSessionHead(head: string): SessionHeadScan {
  let cwd: string | null = null;
  let branch: string | null = null;
  let preview: string | null = null;
  for (const line of head.split("\n")) {
    if (line.length === 0) continue;
    try {
      const obj = JSON.parse(line) as ParsedSessionLine;
      if (cwd === null && typeof obj.cwd === "string" && obj.cwd.length > 0) {
        cwd = obj.cwd;
      }
      if (branch === null && typeof obj.gitBranch === "string" && obj.gitBranch.length > 0) {
        branch = obj.gitBranch;
      }
      // A meta message is what the session told the model, never what the user wrote.
      if (preview === null && !obj.isSidechain && obj.isMeta !== true) {
        const userText = firstUserText(obj);
        if (userText && !userText.trimStart().startsWith("<")) preview = userText;
      }
      if (cwd !== null && branch !== null && preview !== null) break;
    } catch {}
  }
  return { cwd, branch, preview };
}

/** What one session file says about itself, read from its bounded head and tail windows. */
export interface SessionSummary {
  readonly stat: SessionFileStat;
  /** False when the file could not be opened; every other field is then null. */
  readonly readable: boolean;
  readonly title: string | null;
  readonly preview: string | null;
  readonly cwd: string | null;
  readonly branch: string | null;
  /** The user archived the session; it stays listed, and `/resume` hides it until asked. */
  readonly archived: boolean;
  /** Where the session was imported from, as a user reads it; null for a session made here. */
  readonly importedFrom: string | null;
}

export interface SummarizeSessionInput {
  row: SessionFileStat;
  filter: SessionCwdFilter | undefined;
  buffer: Buffer;
}

interface SessionWindowSummary {
  summary: SessionSummary;
  window: SessionLite | null;
}

/** Undefined when the session belongs to a directory outside the filter. */
export async function summarizeSession(
  input: SummarizeSessionInput,
): Promise<SessionSummary | undefined> {
  return (await summarizeSessionWindow(input))?.summary;
}

async function summarizeSessionWindow(
  input: SummarizeSessionInput,
): Promise<SessionWindowSummary | undefined> {
  const window = await readSessionLite({
    path: input.row.path,
    sizeBytes: input.row.sizeBytes,
    buffer: input.buffer,
  });
  if (window === null) {
    if (!input.row.slugMatched) return undefined;
    return { summary: unreadableSummary(input.row), window };
  }
  const scanned = scanSessionHead(window.head);
  const imported = importedSessionMarks().get(input.row.id);
  if (imported !== undefined && !importedIntoFilter(imported, input.filter)) return undefined;
  const cwdMatched =
    input.filter !== undefined && scanned.cwd !== null && input.filter.matchSet.has(scanned.cwd);
  if (input.filter !== undefined && !input.row.slugMatched && !cwdMatched) return undefined;
  if (isConversationless(window, input.row.sizeBytes) && !isSessionAlive(input.row.id))
    return undefined;
  const title = displayTitleFrom(titlesFromHeadTail(window));
  return {
    summary: {
      stat: input.row,
      readable: true,
      title: title !== undefined ? flattenLine(title) : null,
      preview: scanned.preview !== null ? flattenLine(scanned.preview) : null,
      cwd: scanned.cwd,
      branch: scanned.branch,
      archived: archivedFromHeadTail(window),
      importedFrom: imported?.sourceLabel ?? null,
    },
    window,
  };
}

/**
 * A stored session with nothing to show: no title and no conversation turn, only the
 * settings and notices a run wrote before anyone sent a prompt. Listing leaves it out
 * unless a running process holds it. In the temporary store, retention removes it after a day.
 */
export function isConversationless(window: SessionLite, sizeBytes: number): boolean {
  return (
    displayTitleFrom(titlesFromHeadTail(window)) === undefined &&
    !holdsConversation(window, sizeBytes)
  );
}

/**
 * Whether a session file holds a conversation turn. One the head window reads whole
 * is checked line by line; a longer one counts as holding one unread, since a turn can
 * sit between the windows and a file of settings and notices alone stays far shorter.
 */
function holdsConversation(window: SessionLite, sizeBytes: number): boolean {
  if (sizeBytes > LITE_READ_BYTES) return true;
  return window.head.split("\n").some(isConversationLine);
}

function isConversationLine(line: string): boolean {
  const envelope = parsedLine(line);
  if (envelope === null || envelope.isSidechain === true) return false;
  return recordsFromParsedLine(envelope).some(isMessageRecord);
}

/**
 * An imported session belongs to the directory its import placed it under, not to
 * every directory that shares its folder name.
 */
function importedIntoFilter(
  imported: ImportedSessionMark,
  filter: SessionCwdFilter | undefined,
): boolean {
  if (filter === undefined) return true;
  return (
    filter.matchSet.has(imported.directory) ||
    filter.matchSet.has(canonicalizeCwd(imported.directory))
  );
}

function unreadableSummary(row: SessionFileStat): SessionSummary {
  return {
    stat: row,
    readable: false,
    title: null,
    preview: null,
    cwd: null,
    branch: null,
    archived: false,
    importedFrom: null,
  };
}

/** Position in the newest-first order: the last session a page returned. */
export interface SessionListCursor {
  readonly mtimeMs: number;
  readonly sessionId: string;
}

export function sessionListCursorText(cursor: SessionListCursor): string {
  return `${cursor.mtimeMs}:${cursor.sessionId}`;
}

export function parseSessionListCursor(text: string): SessionListCursor | null {
  const separator = text.indexOf(":");
  if (separator <= 0 || separator === text.length - 1) return null;
  const mtimeMs = Number(text.slice(0, separator));
  if (!Number.isFinite(mtimeMs)) return null;
  return { mtimeMs, sessionId: text.slice(separator + 1) };
}

/** Session files a page reads at once. */
const LIST_READ_AHEAD = 8;

function newestFirst(a: SessionFileStat, b: SessionFileStat): number {
  if (a.mtime !== b.mtime) return b.mtime - a.mtime;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function isAfterCursor(row: SessionFileStat, cursor: SessionListCursor): boolean {
  if (row.mtime !== cursor.mtimeMs) return row.mtime < cursor.mtimeMs;
  return row.id > cursor.sessionId;
}

export interface SessionWorktree {
  readonly path: string;
  readonly branch: string | null;
  readonly exists: boolean;
}

/** The process that holds a session open, from the session registry. */
export interface SessionHolder {
  readonly client: SessionClient | null;
  readonly clientName: string | null;
  readonly pid: number;
  readonly status: SessionStatus;
  readonly self: boolean;
}

export interface ListedSession extends SessionSummary {
  readonly cwd: string;
  readonly createdAt: string | null;
  /** The runtime kind that wrote the session's first message. */
  readonly origin: string | null;
  /** The latest directory the session's records name. */
  readonly directory: string;
  readonly worktree: SessionWorktree | null;
  readonly route: ProviderModelRoute | null;
  /** The extra sign-in the session is fixed to, by provider; empty for standard sign-ins. */
  readonly signIns: Readonly<Record<string, string>>;
  readonly holder: SessionHolder | null;
  /** The client that last wrote a turn, from its last-client line. */
  readonly lastClient: SessionLastClient | null;
}

export interface SessionListRequest {
  readonly cwd: string | undefined;
  readonly after: SessionListCursor | null;
  readonly limit: number;
}

export interface SessionListPage {
  readonly sessions: ListedSession[];
  readonly nextCursor: SessionListCursor | null;
}

/**
 * One page of the sessions for a directory (or every session), newest first.
 * Filtering happens before paging, so every page but the last holds `limit`
 * sessions; a session written to between two pages moves ahead of the cursor
 * instead of shifting the pages after it.
 */
export async function listSessions(request: SessionListRequest): Promise<SessionListPage> {
  const filter = request.cwd === undefined ? undefined : await sessionCwdFilterFor(request.cwd);
  const after = request.after;
  const rows = (await listSessionFileStats(filter))
    .filter((row) => after === null || isAfterCursor(row, after))
    .sort(newestFirst);
  const sessions: ListedSession[] = [];
  for (let start = 0; start < rows.length; start += LIST_READ_AHEAD) {
    const reads = await Promise.all(
      rows
        .slice(start, start + LIST_READ_AHEAD)
        .map((row) =>
          summarizeSessionWindow({ row, filter, buffer: Buffer.alloc(LITE_READ_BYTES) }),
        ),
    );
    for (const read of reads) {
      if (read === undefined || read.window === null || read.summary.cwd === null) continue;
      const last = sessions.at(-1);
      if (last !== undefined && sessions.length >= request.limit) {
        return { sessions, nextCursor: { mtimeMs: last.stat.mtime, sessionId: last.stat.id } };
      }
      sessions.push(listedSessionFrom(read.summary, read.summary.cwd, read.window));
    }
  }
  return { sessions, nextCursor: null };
}

function listedSessionFrom(
  summary: SessionSummary,
  cwd: string,
  window: SessionLite,
): ListedSession {
  const start = scanSessionStart(window.head);
  const latest = scanSessionLatest(window.tail);
  const directory = latest.worktree?.activePath ?? storedFolder(latest, cwd);
  return {
    ...summary,
    cwd,
    createdAt: start.createdAt,
    origin: start.origin,
    directory,
    worktree:
      latest.worktree !== null ? stampedWorktree(latest.worktree) : linkedWorktreeAt(directory),
    route: latest.route,
    // A session's sign-ins never change, so its first settings say them when the tail does not.
    signIns: latest.signIns ?? headSignIns(window.head),
    holder: holderOf(summary.stat.id),
    lastClient: lastClientFromHeadTail(window),
  };
}

interface SessionStartScan {
  createdAt: string | null;
  origin: string | null;
}

function scanSessionStart(head: string): SessionStartScan {
  let createdAt: string | null = null;
  let origin: string | null = null;
  for (const line of head.split("\n")) {
    const envelope = parsedLine(line);
    if (envelope === null) continue;
    if (createdAt === null) createdAt = isoTimestamp(envelope.timestamp);
    if (origin === null && typeof envelope.entrypoint === "string" && envelope.entrypoint !== "")
      origin = envelope.entrypoint;
    if (createdAt !== null && origin !== null) break;
  }
  return { createdAt, origin };
}

/** Where a session file says it is stored, and the branch it first recorded. */
export interface StoredSessionStamp {
  readonly cwd: string;
  readonly branch: string | null;
}

/**
 * The folder a session is stored under, which `session/resume` continues it in: every line names
 * the folder it was written to, and moving the session (`/cd`, entering a worktree) moves the file.
 */
function storedFolder<HeadCwd extends string | null>(
  latest: SessionLatestScan,
  headCwd: HeadCwd,
): string | HeadCwd {
  return latest.directory ?? headCwd;
}

/** The storage directory the newest line records (else the first line's), from the bounded windows. */
export async function storedSessionStamp(path: string): Promise<StoredSessionStamp | null> {
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(path)).size;
  } catch {
    return null;
  }
  const window = await readSessionLite({ path, sizeBytes, buffer: Buffer.alloc(LITE_READ_BYTES) });
  if (window === null) return null;
  const head = scanSessionHead(window.head);
  const cwd = storedFolder(scanSessionLatest(window.tail), head.cwd);
  return cwd !== null ? { cwd, branch: head.branch } : null;
}

interface SessionLatestScan {
  directory: string | null;
  route: ProviderModelRoute | null;
  /** Null when the tail holds no session_meta. */
  signIns: Readonly<Record<string, string>> | null;
  /** The latest worktree stamp, when it records an active worktree. */
  worktree: SessionWorktreeState | null;
}

function scanSessionLatest(tail: string): SessionLatestScan {
  let directory: string | null = null;
  let route: ProviderModelRoute | null = null;
  let stamp: SessionRecord | null = null;
  let signIns: Readonly<Record<string, string>> | null = null;
  const lines = tail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const envelope = parsedLine(lines[index] ?? "");
    if (envelope === null) continue;
    if (directory === null && typeof envelope.cwd === "string" && envelope.cwd !== "")
      directory = envelope.cwd;
    for (const record of recordsFromParsedLine(envelope).reverse()) {
      if (route === null && !("isSidechain" in record && record.isSidechain === true))
        route = routeOf(record);
      if (stamp === null && record.type === "worktree_state") stamp = record;
      if (signIns === null && record.type === "session_meta") signIns = record.signIns ?? {};
    }
    if (directory !== null && route !== null && stamp !== null && signIns !== null) break;
  }
  const stamped = stampedWorktreeStateFrom(stamp !== null ? [stamp] : []);
  return {
    directory,
    route,
    signIns,
    worktree: stamped.stamped ? stamped.state : null,
  };
}

function headSignIns(head: string): Readonly<Record<string, string>> {
  for (const line of head.split("\n")) {
    const envelope = parsedLine(line);
    if (envelope === null) continue;
    for (const record of recordsFromParsedLine(envelope))
      if (record.type === "session_meta") return record.signIns ?? {};
  }
  return {};
}

function parsedLine(line: string): Record<string, unknown> | null {
  if (line.length === 0) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isoTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function routeOf(record: SessionRecord): ProviderModelRoute | null {
  if (!("route" in record || "provider" in record)) return null;
  return normalizeRecordRoute(record).route ?? null;
}

function stampedWorktree(state: SessionWorktreeState): SessionWorktree {
  const exists = existsSync(state.activePath);
  const branch = (exists ? linkedWorktreeAt(state.activePath)?.branch : null) ?? null;
  return { path: state.activePath, branch: branch ?? state.managedBranch ?? null, exists };
}

/** The linked git worktree a directory sits in, read from git's own files. */
function linkedWorktreeAt(directory: string): SessionWorktree | null {
  const root = gitAncestorRoot(directory);
  if (root === null) return null;
  try {
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(root, ".git"), "utf8"));
    if (!pointer?.[1]) return null;
    const gitDir = resolve(root, pointer[1].trim());
    // A submodule's git directory has no commondir; a linked worktree's always does.
    if (!existsSync(join(gitDir, "commondir"))) return null;
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const branch = /^ref:\s+refs\/heads\/(.+)$/.exec(head)?.[1] ?? null;
    return { path: root, branch, exists: true };
  } catch {
    return null;
  }
}

function holderOf(sessionId: string): SessionHolder | null {
  const entry = liveSessionEntry(sessionId);
  return entry !== null ? sessionHolderFrom(entry) : null;
}

export function sessionHolderFrom(entry: SessionRegistryEntry): SessionHolder {
  return {
    client: entry.client,
    clientName: entry.clientName,
    pid: entry.pid,
    status: entry.status,
    self: isOwnEntry(entry),
  };
}
