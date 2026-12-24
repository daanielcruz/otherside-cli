import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { readBoundedJson } from "./bounded-json.ts";
import { findLedger, type ImportLedger, importedSessionsOf, readAllLedgers } from "./ledger.ts";
import {
  type ResolvedDirectory,
  recordedDirectory,
  resolveFolderDirectory,
} from "./project-directory.ts";
import { STORE_RETENTION_DEFAULT_DAYS, storeFolderMatches } from "./source.ts";
import type { ImportRow, ImportSourceLocation, RowStatus, SourceSession } from "./types.ts";

const SESSION_SUFFIX = ".jsonl";
const HEAD_READ_BYTES = 131_072;
/** The store's app-state file is read for its project paths only, and only up to this size. */
const CONFIG_READ_LIMIT_BYTES = 16 * 1024 * 1024;
const SMALL_JSON_LIMIT_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const MEMORY_INDEX = "MEMORY.md";

/**
 * Every project the store holds, from directory listings, sizes and one bounded
 * head read per session file: no transcript is parsed past its first lines.
 */
export async function discoverProjects(
  location: ImportSourceLocation,
  now: number = Date.now(),
): Promise<ImportRow[]> {
  const projectsDir = join(location.storeRoot, "projects");
  const folders = await listFolders(projectsDir);
  const configuredPaths = await readConfiguredProjectPaths(location.configFile);
  const retentionDays = await readStoreRetentionDays(location.storeRoot);
  const rows: ImportRow[] = [];
  for (const folder of folders) {
    rows.push(
      ...(await rowsForFolder({
        folder,
        folderPath: join(projectsDir, folder),
        configuredPaths,
        retentionDays,
        now,
      })),
    );
  }
  return [...rows, ...rowsOnlyInLedgers(rows, now)].sort(menuOrder);
}

/** Projects imported earlier whose folder the store no longer has: still listed, so they can be undone. */
function rowsOnlyInLedgers(rows: readonly ImportRow[], now: number): ImportRow[] {
  const listed = new Set(rows.flatMap((row) => (row.directory === null ? [] : [row.directory])));
  return readAllLedgers()
    .filter((ledger) => ledger.items.length > 0 && !listed.has(ledger.project.directory))
    .map((ledger) =>
      buildRow({
        folder: ledger.project.sourceFolder,
        resolved: recordedDirectory(ledger.project.recordedDirectory ?? ledger.project.directory),
        sessions: [],
        memoryNotes: 0,
        retentionDays: null,
        now,
      }),
    );
}

/** The row a handle names: where the project lives, where the source recorded it, or its folder name. */
export function findRow(rows: readonly ImportRow[], handle: string): ImportRow | undefined {
  return (
    rows.find((row) => row.id === handle) ??
    rows.find((row) => row.directory === handle) ??
    rows.find((row) => row.recordedDirectory === handle) ??
    rows.find((row) => row.sourceFolder === handle)
  );
}

interface FolderInput {
  folder: string;
  folderPath: string;
  configuredPaths: readonly string[];
  retentionDays: number | null;
  now: number;
}

async function rowsForFolder(input: FolderInput): Promise<ImportRow[]> {
  const sessions = await listFolderSessions(input.folderPath);
  const memoryNotes = await countMemoryNotes(input.folderPath);
  const byDirectory = new Map<string, SourceSession[]>();
  const unplaced: SourceSession[] = [];
  for (const session of sessions) {
    if (session.firstCwd === null) {
      unplaced.push(session);
      continue;
    }
    const group = byDirectory.get(session.firstCwd);
    if (group) group.push(session);
    else byDirectory.set(session.firstCwd, [session]);
  }
  const groups: { resolved: ResolvedDirectory; sessions: SourceSession[] }[] = [
    ...byDirectory.entries(),
  ].map(([directory, grouped]) => ({ resolved: recordedDirectory(directory), sessions: grouped }));
  if (groups.length === 0) {
    groups.push({
      resolved: await resolveFolderDirectory(input.folder, input.configuredPaths),
      sessions: unplaced,
    });
  } else if (unplaced.length > 0) {
    homeGroup(groups, input.folder).sessions.push(...unplaced);
  }
  const home = homeGroup(groups, input.folder);
  return groups.map((group) =>
    buildRow({
      folder: input.folder,
      resolved: group.resolved,
      sessions: group.sessions,
      memoryNotes: group === home ? memoryNotes : 0,
      retentionDays: input.retentionDays,
      now: input.now,
    }),
  );
}

function homeGroup<T extends { resolved: ResolvedDirectory }>(groups: T[], folder: string): T {
  const matching = groups.find(
    (group) =>
      group.resolved.directory !== null && storeFolderMatches(group.resolved.directory, folder),
  );
  return matching ?? (groups[0] as T);
}

interface RowInput {
  folder: string;
  resolved: ResolvedDirectory;
  sessions: SourceSession[];
  memoryNotes: number;
  retentionDays: number | null;
  now: number;
}

function buildRow(input: RowInput): ImportRow {
  const { sessions } = input;
  const ledger = findLedger(input.resolved.directory, input.folder);
  const resolved = placedByLedger(input.resolved, ledger);
  const progress = importProgress(ledger, sessions);
  const startedAt = sessions.flatMap((session) =>
    session.startedAt === null ? [] : [session.startedAt],
  );
  const modifiedAt = sessions.map((session) => session.modifiedAt);
  const oldestModified = modifiedAt.length > 0 ? Math.min(...modifiedAt) : null;
  return {
    id: resolved.directory ?? input.folder,
    sourceFolder: input.folder,
    recordedDirectory: input.resolved.directory,
    directory: resolved.directory,
    directoryState: resolved.state,
    evidence: resolved.evidence,
    candidates: resolved.candidates,
    sessions: [...sessions].sort((a, b) => b.modifiedAt - a.modifiedAt),
    totalBytes: sessions.reduce((sum, session) => sum + session.bytes + session.sidecarBytes, 0),
    firstAt: startedAt.length > 0 ? Math.min(...startedAt) : oldestModified,
    lastAt: modifiedAt.length > 0 ? Math.max(...modifiedAt) : null,
    memoryNotes: input.memoryNotes,
    ...progress,
    oldestExpiresInDays:
      oldestModified === null || input.retentionDays === null
        ? null
        : Math.max(
            0,
            Math.ceil((oldestModified + input.retentionDays * DAY_MS - input.now) / DAY_MS),
          ),
  };
}

/** A project imported earlier lives where its ledger placed it, which the user may have chosen. */
function placedByLedger(
  resolved: ResolvedDirectory,
  ledger: ImportLedger | null,
): ResolvedDirectory {
  if (ledger === null || ledger.project.directory === resolved.directory) return resolved;
  return { ...recordedDirectory(ledger.project.directory), evidence: resolved.evidence };
}

function importProgress(
  ledger: ImportLedger | null,
  sessions: readonly SourceSession[],
): Pick<ImportRow, "status" | "importedSessions" | "pendingSessions"> {
  const imported = importedSessionsOf(ledger);
  const pendingSessions = sessions.filter(
    (session) => imported.get(session.id)?.sourceBytes !== session.bytes,
  ).length;
  const status = rowStatus({
    sessionCount: sessions.length,
    importedCount: imported.size,
    pendingSessions,
    undone: ledger?.runs.at(-1)?.kind === "undo",
  });
  return { status, importedSessions: imported.size, pendingSessions };
}

interface StatusInput {
  sessionCount: number;
  importedCount: number;
  pendingSessions: number;
  undone: boolean;
}

function rowStatus(input: StatusInput): RowStatus {
  if (input.sessionCount === 0 && input.importedCount === 0) return "nothing";
  if (input.importedCount === 0) return input.undone ? "undone" : "new";
  return input.pendingSessions === 0 ? "imported" : "updated";
}

function menuOrder(a: ImportRow, b: ImportRow): number {
  const aEmpty = a.status === "nothing" ? 1 : 0;
  const bEmpty = b.status === "nothing" ? 1 : 0;
  if (aEmpty !== bEmpty) return aEmpty - bEmpty;
  return (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.id.localeCompare(b.id);
}

async function listFolders(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function listFolderSessions(folderPath: string): Promise<SourceSession[]> {
  let names: string[];
  try {
    names = await readdir(folderPath);
  } catch {
    return [];
  }
  const sessions = await Promise.all(
    names
      .filter((name) => name.endsWith(SESSION_SUFFIX))
      .map((name) => readSourceSession(folderPath, name)),
  );
  return sessions.filter((session): session is SourceSession => session !== null);
}

async function readSourceSession(folderPath: string, name: string): Promise<SourceSession | null> {
  const path = join(folderPath, name);
  const id = name.slice(0, -SESSION_SUFFIX.length);
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    const head = await readSessionHead(path);
    return {
      id,
      path,
      bytes: info.size,
      sidecarBytes: await treeBytes(join(folderPath, id)),
      modifiedAt: info.mtimeMs,
      firstCwd: head.cwd,
      startedAt: head.startedAt,
    };
  } catch {
    return null;
  }
}

interface SessionHead {
  cwd: string | null;
  startedAt: number | null;
}

/** The first directory and timestamp the session records, from its first bytes only. */
export async function readSessionHead(path: string): Promise<SessionHead> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(HEAD_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_READ_BYTES, 0);
    let cwd: string | null = null;
    let startedAt: number | null = null;
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      const record = parseRecord(line);
      if (record === null) continue;
      if (cwd === null && typeof record.cwd === "string" && record.cwd.length > 0) {
        cwd = record.cwd;
      }
      if (startedAt === null && typeof record.timestamp === "string") {
        const at = Date.parse(record.timestamp);
        if (!Number.isNaN(at)) startedAt = at;
      }
      if (cwd !== null && startedAt !== null) break;
    }
    return { cwd, startedAt };
  } finally {
    await handle.close();
  }
}

function parseRecord(line: string): Record<string, unknown> | null {
  if (line.trim().length === 0) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function treeBytes(dir: string): Promise<number> {
  let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    else if (entry.isFile()) total += (await stat(path).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

async function countMemoryNotes(folderPath: string): Promise<number> {
  try {
    const names = await readdir(join(folderPath, "memory"));
    return names.filter((name) => name.endsWith(".md") && name !== MEMORY_INDEX).length;
  } catch {
    return 0;
  }
}

/** The project paths the store's app-state file lists; nothing else in it is read into anything. */
async function readConfiguredProjectPaths(configFile: string): Promise<string[]> {
  const parsed = await readBoundedJson(configFile, CONFIG_READ_LIMIT_BYTES);
  if (parsed === null || !isRecord(parsed.projects)) return [];
  return Object.keys(parsed.projects);
}

/** The store's own retention in days, or null when it keeps sessions forever. */
async function readStoreRetentionDays(storeRoot: string): Promise<number | null> {
  const settings = await readBoundedJson(join(storeRoot, "settings.json"), SMALL_JSON_LIMIT_BYTES);
  const days = settings?.cleanupPeriodDays;
  if (days === 0) return null;
  if (typeof days === "number" && Number.isFinite(days) && days > 0) return days;
  return STORE_RETENTION_DEFAULT_DAYS;
}
