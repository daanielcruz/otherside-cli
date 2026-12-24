import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { sessionRegistryDir } from "@/kernel/std/fs/paths.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { isProcessAlive } from "@/kernel/std/proc/process-alive.ts";
import { startedAtMs } from "@/kernel/std/proc/process-groups/marker.ts";
import { readProcessRow } from "@/kernel/std/proc/process-groups/table.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export const SESSION_CLIENTS = ["terminal", "acp"] as const;
export type SessionClient = (typeof SESSION_CLIENTS)[number];

export type SessionStatus = "busy" | "idle";

/**
 * The one process that holds a session open. The process start time tells the
 * holder apart from a later process that was given the same pid.
 */
export interface SessionRegistryEntry {
  sessionId: string;
  cwd: string;
  pid: number;
  /** Epoch ms the holding process started; null in entries that predate it. */
  processStartedAt: number | null;
  client: SessionClient | null;
  clientName: string | null;
  status: SessionStatus;
  startedAt: number;
  updatedAt: number;
  /** The extra sign-in the session is fixed to, by provider; absent when it uses none. */
  signIns?: Readonly<Record<string, string>>;
}

export interface SessionClaimRequest {
  sessionId: string;
  cwd: string;
  client: SessionClient;
  clientName: string | null;
}

export type SessionClaim = { claimed: true } | { claimed: false; holder: SessionRegistryEntry };

/** `ps` start times have second precision, and this process measures its own from uptime. */
const PROCESS_START_TOLERANCE_MS = 2_000;
/** A stale entry another claimer replaces between our read and our create costs one more look. */
const CLAIM_ATTEMPTS = 3;

const ownProcessStartedAt = Date.now() - process.uptime() * 1_000;

function entryPath(sessionId: string): string {
  return join(sessionRegistryDir(), `${sessionId}.json`);
}

/**
 * Takes the session for this process with an exclusive create, unless another
 * running process holds it. An entry this process already holds is renewed; an
 * entry whose process has ended (or whose pid now names another process) is
 * removed and the claim retried.
 */
export function claimSession(request: SessionClaimRequest): SessionClaim {
  mkdirSync(sessionRegistryDir(), { recursive: true, mode: 0o700 });
  const now = Date.now();
  const entry: SessionRegistryEntry = {
    sessionId: request.sessionId,
    cwd: request.cwd,
    pid: process.pid,
    processStartedAt: ownProcessStartedAt,
    client: request.client,
    clientName: request.clientName,
    status: "idle",
    startedAt: now,
    updatedAt: now,
  };
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    if (createEntry(entry)) return { claimed: true };
    const current = readEntry(request.sessionId);
    if (current !== null && isOwnEntry(current)) {
      rewriteOwnEntry(request.sessionId, () => ({
        ...entry,
        startedAt: current.startedAt,
        ...(current.signIns ? { signIns: current.signIns } : {}),
      }));
      return { claimed: true };
    }
    if (current !== null && isHolderRunning(current)) return { claimed: false, holder: current };
    removeStaleEntry(request.sessionId);
  }
  const holder = readEntry(request.sessionId);
  if (holder === null) throw new Error(`Could not claim session ${request.sessionId}.`);
  return { claimed: false, holder };
}

/** Gives the session up, only when this process is the one that holds it. */
export function releaseSession(sessionId: string): void {
  const path = entryPath(sessionId);
  try {
    withFileLockSync(path, () => {
      const current = readEntry(sessionId);
      if (current !== null && isOwnEntry(current)) unlinkQuietly(path);
    });
  } catch {}
}

/** The entry of a session whose holding process is still running; a stale entry is removed. */
export function liveSessionEntry(sessionId: string): SessionRegistryEntry | null {
  const entry = readEntry(sessionId);
  if (entry === null) return null;
  if (isOwnEntry(entry) || isHolderRunning(entry)) return entry;
  removeStaleEntry(sessionId);
  return null;
}

export function isSessionAlive(sessionId: string): boolean {
  return liveSessionEntry(sessionId) !== null;
}

/** The running process other than this one that holds the session, if any. */
export function sessionHeldElsewhere(sessionId: string): SessionRegistryEntry | null {
  const entry = liveSessionEntry(sessionId);
  return entry !== null && !isOwnEntry(entry) ? entry : null;
}

/** Who holds a session, as the user reads it: the client's name, or else its kind. */
export function sessionHolderName(entry: SessionRegistryEntry): string {
  return entry.clientName ?? CLIENT_LABELS[entry.client ?? "unknown"];
}

/** The holder's name with its pid, for messages that ask the user to act on it. */
export function sessionHolderLabel(entry: SessionRegistryEntry): string {
  return `${sessionHolderName(entry)} (pid ${entry.pid})`;
}

const CLIENT_LABELS: Record<SessionClient | "unknown", string> = {
  terminal: "another terminal",
  acp: "another app",
  unknown: "another process",
};

export function isOwnEntry(entry: SessionRegistryEntry): boolean {
  return entry.pid === process.pid && startsMatch(entry, ownProcessStartedAt);
}

export function updateSessionStatus(sessionId: string, cwd: string, status: SessionStatus): void {
  rewriteOwnEntry(sessionId, (current) => ({ ...current, cwd, status, updatedAt: Date.now() }));
}

/** Records the directory the session moved to, on the entry this process holds. */
export function touchSession(sessionId: string, cwd: string): void {
  rewriteOwnEntry(sessionId, (current) => ({ ...current, cwd, updatedAt: Date.now() }));
}

/** Records the extra sign-ins of a session this process holds, where other processes count them. */
export function recordSessionSignIns(
  sessionId: string,
  signIns: Readonly<Record<string, string>>,
): void {
  rewriteOwnEntry(sessionId, (current) => {
    if (Object.keys(signIns).length > 0) return { ...current, signIns };
    const { signIns: _released, ...rest } = current;
    return rest;
  });
}

/** The extra sign-ins of every session a running process holds, this one included. */
export function liveSessionSignIns(): Readonly<Record<string, string>>[] {
  let names: string[];
  try {
    names = readdirSync(sessionRegistryDir());
  } catch {
    return [];
  }
  const live: Readonly<Record<string, string>>[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const entry = readEntry(name.slice(0, -".json".length));
    if (entry?.signIns && (isOwnEntry(entry) || isHolderRunning(entry))) live.push(entry.signIns);
  }
  return live;
}

/** Removes the entry of a session that no running process holds. */
export function removeStaleEntry(sessionId: string): void {
  const path = entryPath(sessionId);
  try {
    withFileLockSync(path, () => {
      const current = readEntry(sessionId);
      if (current === null || !isHolderRunning(current)) unlinkQuietly(path);
    });
  } catch {}
}

function createEntry(entry: SessionRegistryEntry): boolean {
  const path = entryPath(entry.sessionId);
  const staged = stagedPath(path);
  writeFileSync(staged, JSON.stringify(entry), { mode: 0o600 });
  try {
    // A link appears whole or not at all, so no reader ever sees half an entry.
    linkSync(staged, path);
    return true;
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  } finally {
    unlinkQuietly(staged);
  }
}

function rewriteOwnEntry(
  sessionId: string,
  next: (current: SessionRegistryEntry) => SessionRegistryEntry,
): void {
  const path = entryPath(sessionId);
  try {
    withFileLockSync(path, () => {
      const current = readEntry(sessionId);
      if (current === null || !isOwnEntry(current)) return;
      const staged = stagedPath(path);
      writeFileSync(staged, JSON.stringify(next(current)), { mode: 0o600 });
      renameSync(staged, path);
    });
  } catch {}
}

function stagedPath(path: string): string {
  return `${path}.${process.pid}.${uuidv4()}.tmp`;
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

/**
 * Whether the process an entry names is still the one that wrote it. A pid that
 * is gone, or that now belongs to a process started at another time, is not.
 * Where the process table cannot be read the pid alone decides.
 */
function isHolderRunning(entry: SessionRegistryEntry): boolean {
  if (!isProcessAlive(entry.pid)) return false;
  const row = readProcessRow(entry.pid);
  if (row === undefined) return false;
  if (row === null) return true;
  if (row.zombie) return false;
  const started = startedAtMs(row);
  if (!Number.isFinite(started)) return true;
  if (entry.processStartedAt !== null) return startsMatch(entry, started);
  return started <= entry.startedAt + PROCESS_START_TOLERANCE_MS;
}

function startsMatch(entry: SessionRegistryEntry, processStartedAt: number): boolean {
  if (entry.processStartedAt === null) return false;
  return Math.abs(entry.processStartedAt - processStartedAt) <= PROCESS_START_TOLERANCE_MS;
}

function readEntry(sessionId: string): SessionRegistryEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(entryPath(sessionId), "utf8"));
  } catch {
    return null;
  }
  return entryFrom(parsed);
}

function entryFrom(value: unknown): SessionRegistryEntry | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.pid !== "number" ||
    typeof value.sessionId !== "string" ||
    typeof value.cwd !== "string"
  )
    return null;
  const startedAt = typeof value.startedAt === "number" ? value.startedAt : 0;
  const signIns = isRecord(value.signIns)
    ? Object.fromEntries(
        Object.entries(value.signIns).filter(
          (pair): pair is [string, string] => typeof pair[1] === "string",
        ),
      )
    : undefined;
  return {
    sessionId: value.sessionId,
    cwd: value.cwd,
    pid: value.pid,
    processStartedAt: typeof value.processStartedAt === "number" ? value.processStartedAt : null,
    client: SESSION_CLIENTS.find((client) => client === value.client) ?? null,
    clientName: typeof value.clientName === "string" ? value.clientName : null,
    status: value.status === "busy" ? "busy" : "idle",
    startedAt,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : startedAt,
    ...(signIns ? { signIns } : {}),
  };
}
