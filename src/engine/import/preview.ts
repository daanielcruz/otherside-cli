import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { configRoot, projectPath } from "@/kernel/std/fs/paths.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { readBoundedJson } from "./bounded-json.ts";
import { importedSessionsOf, type LedgerSession, readLedger } from "./ledger.ts";
import { type SessionScan, scanSessionFile } from "./session-scan.ts";
import { projectMcpFile, projectSettingsFiles } from "./source.ts";
import type { ImportRow, ImportSourceLocation } from "./types.ts";

const RECENT_ACTIVITY_MS = 5 * 60 * 1000;
const SMALL_JSON_LIMIT_BYTES = 1024 * 1024;

/** A file the import would write: its source, where it lands, and what it holds. */
export interface PlannedFile {
  readonly sourcePath: string;
  /** Relative to the source store root. */
  readonly source: string;
  /** Relative to this client's config root. */
  readonly target: string;
  readonly bytes: number;
  readonly sha256: string;
}

/**
 * What happens to one session: copied for the first time, refreshed because the
 * source grew, replaced because it changed in place, left as it is, or refused
 * because another session already holds that id here.
 */
export type SessionAction = "import" | "refresh" | "replace" | "unchanged" | "conflict";

export interface SessionPlan {
  readonly id: string;
  readonly action: SessionAction;
  readonly sourceBytes: number;
  readonly main: PlannedFile;
  readonly sidecars: readonly PlannedFile[];
  readonly subagentTranscripts: number;
  readonly toolResultFiles: number;
  /** Links inside the session folder: never followed, never copied. */
  readonly skippedLinks: number;
  readonly recentlyActive: boolean;
  readonly scan: SessionScan;
  readonly subagentUnknownKinds: Readonly<Record<string, number>>;
}

/** Items counted for the record that this version does not import yet. */
export interface LaterItems {
  readonly memoryNotes: number;
  readonly hooks: number;
  readonly permissionRules: number;
  readonly mcpServers: number;
  readonly plans: number;
  readonly rewindSnapshotFiles: number;
}

export interface ImportPreview {
  readonly row: ImportRow;
  /** Where the sessions land; null while the project's directory is not confirmed. */
  readonly directory: string | null;
  /** The directory is gone: sessions open as history until the project is placed again. */
  readonly readOnly: boolean;
  readonly sessions: readonly SessionPlan[];
  /** Sessions imported earlier that the source no longer holds; their copies stay. */
  readonly goneFromSource: readonly string[];
  readonly later: LaterItems;
  readonly digest: string;
}

export interface PreviewInput {
  readonly location: ImportSourceLocation;
  readonly row: ImportRow;
  /** A directory the user chose for a project the store could not place. */
  readonly directory?: string;
  readonly now?: number;
}

/** A full read of one project: every session file and its folder, before anything is written. */
export async function previewImport(input: PreviewInput): Promise<ImportPreview> {
  const { location, row } = input;
  const now = input.now ?? Date.now();
  const directory = input.directory ?? row.directory;
  if (directory === null) return unplacedPreview(row);
  const imported = importedSessionsOf(readLedger(directory));
  const sessions: SessionPlan[] = [];
  for (const session of row.sessions) {
    sessions.push(
      await planSession({
        location,
        directory,
        sessionPath: session.path,
        id: session.id,
        sourceBytes: session.bytes,
        modifiedAt: session.modifiedAt,
        previous: imported.get(session.id),
        now,
      }),
    );
  }
  const present = new Set(row.sessions.map((session) => session.id));
  const goneFromSource = [...imported.keys()].filter((id) => !present.has(id)).sort();
  const later = await laterItems({ location, row, directory, sessions });
  return {
    row,
    directory,
    readOnly: !existsSync(directory),
    sessions,
    goneFromSource,
    later,
    digest: previewDigest(directory, sessions),
  };
}

function unplacedPreview(row: ImportRow): ImportPreview {
  return {
    row,
    directory: null,
    readOnly: true,
    sessions: [],
    goneFromSource: [],
    later: emptyLater(row.memoryNotes),
    digest: previewDigest(row.id, []),
  };
}

function emptyLater(memoryNotes: number): LaterItems {
  return {
    memoryNotes,
    hooks: 0,
    permissionRules: 0,
    mcpServers: 0,
    plans: 0,
    rewindSnapshotFiles: 0,
  };
}

interface PlanSessionInput {
  location: ImportSourceLocation;
  directory: string;
  sessionPath: string;
  id: string;
  sourceBytes: number;
  modifiedAt: number;
  previous: LedgerSession | undefined;
  now: number;
}

async function planSession(input: PlanSessionInput): Promise<SessionPlan> {
  const { location, directory, id } = input;
  const scan = await scanSessionFile(input.sessionPath);
  const targetRoot = relative(configRoot(), projectPath(directory));
  const main: PlannedFile = {
    sourcePath: input.sessionPath,
    source: relative(location.storeRoot, input.sessionPath),
    target: join(targetRoot, `${id}.jsonl`),
    bytes: scan.copyBytes,
    sha256: scan.copySha256,
  };
  const folder = await sessionFolderFiles(input.sessionPath.slice(0, -".jsonl".length));
  const sidecars = folder.files.map((file) => ({
    ...file,
    source: relative(location.storeRoot, file.sourcePath),
    target: join(targetRoot, id, file.inner),
  }));
  const subagentScans = await Promise.all(
    folder.files
      .filter((file) => file.inner.startsWith("subagents/") && file.inner.endsWith(".jsonl"))
      .map((file) => scanSessionFile(file.sourcePath)),
  );
  return {
    id,
    action: await sessionAction({ main, sidecars, previous: input.previous }),
    sourceBytes: input.sourceBytes,
    main,
    sidecars,
    subagentTranscripts: subagentScans.length,
    toolResultFiles: folder.files.filter((file) => file.inner.startsWith("tool-results/")).length,
    skippedLinks: folder.skippedLinks,
    recentlyActive: input.now - input.modifiedAt < RECENT_ACTIVITY_MS,
    scan,
    subagentUnknownKinds: mergeCounts(subagentScans.map((each) => each.unknownKinds)),
  };
}

interface ActionInput {
  main: PlannedFile;
  sidecars: readonly PlannedFile[];
  previous: LedgerSession | undefined;
}

async function sessionAction(input: ActionInput): Promise<SessionAction> {
  const { main, previous } = input;
  if (previous === undefined) {
    return existsSync(join(configRoot(), main.target)) ? "conflict" : "import";
  }
  const copied = new Map(previous.files.map((file) => [file.target, file.sha256]));
  const copiedMain = previous.files.find((file) => file.target === main.target);
  if (copiedMain === undefined) return "replace";
  if (copiedMain.sha256 === main.sha256) {
    const sidecarsMatch = input.sidecars.every((file) => copied.get(file.target) === file.sha256);
    return sidecarsMatch ? "unchanged" : "refresh";
  }
  if (main.bytes <= copiedMain.bytes) return "replace";
  const prefix = await hashFilePrefix(main.sourcePath, copiedMain.bytes);
  return prefix === copiedMain.sha256 ? "refresh" : "replace";
}

interface FolderFile {
  sourcePath: string;
  /** Path inside the session folder, with forward slashes. */
  inner: string;
  bytes: number;
  sha256: string;
}

async function sessionFolderFiles(
  folder: string,
): Promise<{ files: FolderFile[]; skippedLinks: number }> {
  const files: FolderFile[] = [];
  let skippedLinks = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const inner = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await walk(path, `${inner}/`);
      else if (entry.isFile()) files.push({ sourcePath: path, inner, ...(await hashFile(path)) });
      else skippedLinks += 1;
    }
  };
  await walk(folder, "");
  return { files, skippedLinks };
}

async function hashFile(path: string): Promise<{ bytes: number; sha256: string }> {
  const data = await readFile(path);
  return { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

/** SHA-256 of the first `bytes` bytes of a file. */
export async function hashFilePrefix(path: string, bytes: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(Math.min(bytes, 1_048_576));
    let position = 0;
    while (position < bytes) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, bytes - position),
        position,
      );
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

function mergeCounts(counts: readonly Readonly<Record<string, number>>[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const each of counts) {
    for (const [key, count] of Object.entries(each)) out[key] = (out[key] ?? 0) + count;
  }
  return out;
}

/** What the user confirms: any change at the source between preview and import changes it. */
function previewDigest(directory: string, sessions: readonly SessionPlan[]): string {
  const shape = sessions.map((session) => ({
    id: session.id,
    action: session.action,
    files: [session.main, ...session.sidecars].map((file) => [
      file.source,
      file.bytes,
      file.sha256,
    ]),
  }));
  const digest = createHash("sha256").update(JSON.stringify({ directory, shape })).digest("hex");
  return `sha256:${digest}`;
}

interface LaterInput {
  location: ImportSourceLocation;
  row: ImportRow;
  directory: string;
  sessions: readonly SessionPlan[];
}

async function laterItems(input: LaterInput): Promise<LaterItems> {
  const { location, row, directory, sessions } = input;
  const settings = await Promise.all(
    projectSettingsFiles(directory).map((path) => readBoundedJson(path, SMALL_JSON_LIMIT_BYTES)),
  );
  const mcp = await readBoundedJson(projectMcpFile(directory), SMALL_JSON_LIMIT_BYTES);
  const planNames = new Set(sessions.flatMap((session) => session.scan.planNames));
  const plans = [...planNames].filter((name) =>
    existsSync(join(location.storeRoot, "plans", `${name}.md`)),
  ).length;
  const rewindSnapshotFiles = (
    await Promise.all(
      sessions.map((session) => countFiles(join(location.storeRoot, "file-history", session.id))),
    )
  ).reduce((sum, count) => sum + count, 0);
  return {
    memoryNotes: row.memoryNotes,
    hooks: settings.reduce((sum, each) => sum + hookCount(each), 0),
    permissionRules: settings.reduce((sum, each) => sum + permissionRuleCount(each), 0),
    mcpServers: isRecord(mcp?.mcpServers) ? Object.keys(mcp.mcpServers).length : 0,
    plans,
    rewindSnapshotFiles,
  };
}

function hookCount(settings: Record<string, unknown> | null): number {
  if (!isRecord(settings?.hooks)) return 0;
  return Object.values(settings.hooks).reduce<number>(
    (sum, entries) => sum + (Array.isArray(entries) ? entries.length : 0),
    0,
  );
}

function permissionRuleCount(settings: Record<string, unknown> | null): number {
  const permissions = settings?.permissions;
  if (!isRecord(permissions)) return 0;
  return ["allow", "ask", "deny"].reduce((sum, key) => {
    const rules = permissions[key];
    return sum + (Array.isArray(rules) ? rules.length : 0);
  }, 0);
}

async function countFiles(dir: string): Promise<number> {
  try {
    return (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) =>
      entry.isFile(),
    ).length;
  } catch {
    return 0;
  }
}
