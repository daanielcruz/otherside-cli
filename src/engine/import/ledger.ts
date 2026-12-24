import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { withFileLock } from "@/kernel/std/fs/file-lock.ts";
import { configRoot, pathComponent, projectSlug } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync, mkdirSecure } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type DirectoryEvidence, isDirectoryEvidence } from "./directory-evidence.ts";
import { sourceLabelFor } from "./source.ts";

export const LEDGER_VERSION = 1;
const LEDGER_DIRNAME = "imports";
const LEDGER_SLUG_LENGTH = 120;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** One file an import wrote: where it came from and what it held. */
export interface LedgerFile {
  /** Relative to the source store root. */
  readonly source: string;
  /** Relative to this client's config root. */
  readonly target: string;
  readonly bytes: number;
  readonly sha256: string;
}

export type LedgerSessionState = "imported" | "source-gone";

export interface LedgerSession {
  readonly kind: "session";
  readonly sourceId: string;
  readonly sourceBytes: number;
  readonly sourceSha256: string;
  /** The source was still being written when it was copied: the copy stops at its last whole line. */
  readonly sourceOpenAtCopy: boolean;
  readonly clientVersions: readonly string[];
  readonly unknownRecordKinds: Readonly<Record<string, number>>;
  readonly lastActivityAt: string | null;
  readonly files: readonly LedgerFile[];
  readonly importedAt: string;
  readonly state: LedgerSessionState;
}

export type LedgerRunKind = "import" | "undo";

export interface LedgerRun {
  readonly kind: LedgerRunKind;
  readonly at: string;
  readonly client: string;
  readonly previewDigest?: string;
}

export interface LedgerProject {
  readonly sourceFolder: string;
  /** The directory the source recorded; null when the user chose one for an unplaced folder. */
  readonly recordedDirectory: string | null;
  /** Where the project lives now: the session copies sit in its session folder. */
  readonly directory: string;
  readonly evidence: DirectoryEvidence;
}

/** A native session started from an imported one; it is the user's own and outlives an undo. */
export interface LedgerContinuation {
  readonly sourceId: string;
  readonly sessionId: string;
  readonly at: string;
  /** The copy's size when it was made: while it holds, nothing was added to it. */
  readonly bytes: number;
}

export interface ImportLedger {
  readonly version: typeof LEDGER_VERSION;
  readonly source: { readonly kind: string; readonly root: string };
  readonly project: LedgerProject;
  readonly runs: readonly LedgerRun[];
  readonly items: readonly LedgerSession[];
  readonly continuations: readonly LedgerContinuation[];
}

export function ledgerRoot(): string {
  return join(configRoot(), LEDGER_DIRNAME);
}

/** One ledger per project directory; the hash keeps directories that share a folder name apart. */
export function ledgerPathFor(directory: string): string {
  const slug = pathComponent(projectSlug(directory)).slice(0, LEDGER_SLUG_LENGTH);
  const digest = createHash("sha256").update(directory).digest("hex").slice(0, 12);
  return join(ledgerRoot(), `${slug}-${digest}.json`);
}

export function readLedger(directory: string): ImportLedger | null {
  return readLedgerFile(ledgerPathFor(directory));
}

/**
 * The ledger of a source project: by the directory the source recorded, which
 * holds after the project moved, else by the folder when the source recorded none.
 */
export function findLedger(recorded: string | null, sourceFolder: string): ImportLedger | null {
  const ledgers = readAllLedgers();
  if (recorded === null) {
    return (
      ledgers.find(
        (ledger) =>
          ledger.project.recordedDirectory === null && ledger.project.sourceFolder === sourceFolder,
      ) ?? null
    );
  }
  return (
    ledgers.find((ledger) => ledger.project.recordedDirectory === recorded) ?? readLedger(recorded)
  );
}

export function readAllLedgers(): ImportLedger[] {
  let names: string[];
  try {
    names = readdirSync(ledgerRoot());
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const ledger = readLedgerFile(join(ledgerRoot(), name));
      return ledger === null ? [] : [ledger];
    });
}

/** Runs `fn` holding the one lock every change to a project's ledger and its files takes. */
export function withLedgerLock<T>(directory: string, fn: () => Promise<T>): Promise<T> {
  mkdirSecure(ledgerRoot(), PRIVATE_DIR_MODE);
  return withFileLock(ledgerPathFor(directory), fn);
}

export function writeLedger(ledger: ImportLedger): void {
  mkdirSecure(ledgerRoot(), PRIVATE_DIR_MODE);
  atomicWriteFileSync(
    ledgerPathFor(ledger.project.directory),
    `${JSON.stringify(ledger, null, 2)}\n`,
    PRIVATE_FILE_MODE,
  );
}

/** Sessions a ledger holds as imported, keyed by session id. */
export function importedSessionsOf(ledger: ImportLedger | null): Map<string, LedgerSession> {
  const out = new Map<string, LedgerSession>();
  for (const item of ledger?.items ?? []) out.set(item.sourceId, item);
  return out;
}

/** What this client knows about a session it imported. */
export interface ImportedSessionMark {
  /** The project directory the import placed it under. */
  readonly directory: string;
  readonly importedAt: number;
  /** The name a user reads for where it came from. */
  readonly sourceLabel: string;
}

interface MarkCache {
  root: string;
  stamp: number;
  marks: ReadonlyMap<string, ImportedSessionMark>;
}

let markCache: MarkCache | null = null;

/**
 * Imported sessions by session id, read from every ledger. Re-read only when the
 * ledger folder changes: each ledger write renames a file into it.
 */
export function importedSessionMarks(): ReadonlyMap<string, ImportedSessionMark> {
  const root = ledgerRoot();
  let stamp: number;
  try {
    stamp = statSync(root).mtimeMs;
  } catch {
    return new Map();
  }
  if (markCache !== null && markCache.root === root && markCache.stamp === stamp) {
    return markCache.marks;
  }
  const marks = new Map<string, ImportedSessionMark>();
  for (const ledger of readAllLedgers()) {
    const sourceLabel = sourceLabelFor(ledger.source.kind);
    for (const item of ledger.items) {
      const importedAt = Date.parse(item.importedAt);
      marks.set(item.sourceId, {
        directory: ledger.project.directory,
        importedAt: Number.isNaN(importedAt) ? 0 : importedAt,
        sourceLabel,
      });
    }
  }
  markCache = { root, stamp, marks };
  return marks;
}

function readLedgerFile(path: string): ImportLedger | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  return parseLedger(parsed);
}

function parseLedger(value: unknown): ImportLedger | null {
  if (!isRecord(value) || value.version !== LEDGER_VERSION) return null;
  const source = value.source;
  const project = value.project;
  if (!isRecord(source) || typeof source.kind !== "string" || typeof source.root !== "string") {
    return null;
  }
  if (
    !isRecord(project) ||
    typeof project.sourceFolder !== "string" ||
    typeof project.directory !== "string" ||
    !isDirectoryEvidence(project.evidence)
  ) {
    return null;
  }
  return {
    version: LEDGER_VERSION,
    source: { kind: source.kind, root: source.root },
    project: {
      sourceFolder: project.sourceFolder,
      recordedDirectory:
        typeof project.recordedDirectory === "string" ? project.recordedDirectory : null,
      directory: project.directory,
      evidence: project.evidence,
    },
    runs: Array.isArray(value.runs) ? value.runs.flatMap(parseRun) : [],
    items: Array.isArray(value.items) ? value.items.flatMap(parseSession) : [],
    continuations: Array.isArray(value.continuations)
      ? value.continuations.flatMap(parseContinuation)
      : [],
  };
}

function parseContinuation(value: unknown): LedgerContinuation[] {
  if (
    !isRecord(value) ||
    typeof value.sourceId !== "string" ||
    typeof value.sessionId !== "string" ||
    typeof value.at !== "string"
  ) {
    return [];
  }
  const bytes = typeof value.bytes === "number" ? value.bytes : -1;
  return [{ sourceId: value.sourceId, sessionId: value.sessionId, at: value.at, bytes }];
}

function parseRun(value: unknown): LedgerRun[] {
  if (!isRecord(value) || typeof value.at !== "string" || typeof value.client !== "string") {
    return [];
  }
  if (value.kind !== "import" && value.kind !== "undo") return [];
  return [
    {
      kind: value.kind,
      at: value.at,
      client: value.client,
      ...(typeof value.previewDigest === "string" ? { previewDigest: value.previewDigest } : {}),
    },
  ];
}

function parseSession(value: unknown): LedgerSession[] {
  if (!isRecord(value) || value.kind !== "session") return [];
  if (
    typeof value.sourceId !== "string" ||
    typeof value.sourceBytes !== "number" ||
    typeof value.sourceSha256 !== "string" ||
    typeof value.importedAt !== "string" ||
    !Array.isArray(value.files)
  ) {
    return [];
  }
  const state: LedgerSessionState = value.state === "source-gone" ? "source-gone" : "imported";
  return [
    {
      kind: "session",
      sourceId: value.sourceId,
      sourceBytes: value.sourceBytes,
      sourceSha256: value.sourceSha256,
      sourceOpenAtCopy: value.sourceOpenAtCopy === true,
      clientVersions: Array.isArray(value.clientVersions)
        ? value.clientVersions.filter((version): version is string => typeof version === "string")
        : [],
      unknownRecordKinds: parseCounts(value.unknownRecordKinds),
      lastActivityAt: typeof value.lastActivityAt === "string" ? value.lastActivityAt : null,
      files: value.files.flatMap(parseFile),
      importedAt: value.importedAt,
      state,
    },
  ];
}

function parseFile(value: unknown): LedgerFile[] {
  if (
    !isRecord(value) ||
    typeof value.source !== "string" ||
    typeof value.target !== "string" ||
    typeof value.bytes !== "number" ||
    typeof value.sha256 !== "string"
  ) {
    return [];
  }
  return [{ source: value.source, target: value.target, bytes: value.bytes, sha256: value.sha256 }];
}

function parseCounts(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, count] of Object.entries(value)) {
    if (typeof count === "number" && Number.isFinite(count)) out[key] = count;
  }
  return out;
}
