import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { mergedUnknownKinds } from "./describe.ts";
import {
  type ImportLedger,
  importedSessionsOf,
  type LedgerFile,
  type LedgerSession,
  readLedger,
  withLedgerLock,
  writeLedger,
} from "./ledger.ts";
import {
  type ImportPreview,
  type PlannedFile,
  previewImport,
  type SessionPlan,
} from "./preview.ts";
import { AGENT_STORE_KIND } from "./source.ts";
import { copyVerified, sourcePath, storePath } from "./store-files.ts";
import type { ImportRow, ImportSourceLocation } from "./types.ts";

export class ImportRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRefusedError";
  }
}

export interface ApplyInput {
  readonly location: ImportSourceLocation;
  readonly row: ImportRow;
  /** The digest of the preview the user confirmed. */
  readonly digest: string;
  readonly directory?: string;
  readonly now?: number;
}

export interface ApplyResult {
  readonly directory: string;
  readonly readOnly: boolean;
  readonly imported: number;
  readonly refreshed: number;
  readonly unchanged: number;
  readonly conflicts: number;
  readonly files: number;
  readonly bytes: number;
  readonly unknownKinds: Readonly<Record<string, number>>;
}

const COPIED_ACTIONS = new Set(["import", "refresh", "replace"]);

/**
 * Imports what the confirmed preview listed, and only that: the preview is
 * recomputed, and a source that changed since it was shown refuses the import.
 */
export async function applyImport(input: ApplyInput): Promise<ApplyResult> {
  const now = input.now ?? Date.now();
  const preview = await previewImport({
    location: input.location,
    row: input.row,
    ...(input.directory !== undefined ? { directory: input.directory } : {}),
    now,
  });
  if (preview.directory === null) {
    throw new ImportRefusedError("Choose where this project lives before importing it.");
  }
  if (preview.digest !== input.digest) {
    throw new ImportRefusedError("The source changed since the preview. Review it again.");
  }
  const directory = preview.directory;
  return withLedgerLock(directory, async () => {
    const copied: LedgerSession[] = [];
    for (const plan of preview.sessions) {
      if (!COPIED_ACTIONS.has(plan.action)) continue;
      copied.push(await copySession({ location: input.location, plan, now }));
    }
    writeLedger(nextLedger({ preview, directory, copied, location: input.location, now }));
    return importResult(preview, directory, copied);
  });
}

interface CopySessionInput {
  location: ImportSourceLocation;
  plan: SessionPlan;
  now: number;
}

async function copySession(input: CopySessionInput): Promise<LedgerSession> {
  const { plan, location } = input;
  const files: LedgerFile[] = [];
  for (const file of [plan.main, ...plan.sidecars]) {
    await copyPlannedFile(location, file, plan);
    files.push({
      source: file.source,
      target: file.target,
      bytes: file.bytes,
      sha256: file.sha256,
    });
  }
  return {
    kind: "session",
    sourceId: plan.id,
    sourceBytes: plan.sourceBytes,
    sourceSha256: plan.main.sha256,
    sourceOpenAtCopy: plan.recentlyActive || plan.scan.incompleteTail,
    clientVersions: plan.scan.clientVersions,
    unknownRecordKinds: mergedUnknownKinds([plan]),
    lastActivityAt: plan.scan.lastActivityAt,
    files,
    importedAt: new Date(input.now).toISOString(),
    state: "imported",
  };
}

async function copyPlannedFile(
  location: ImportSourceLocation,
  file: PlannedFile,
  plan: SessionPlan,
): Promise<void> {
  const lastActivity =
    plan.scan.lastActivityAt === null ? Number.NaN : Date.parse(plan.scan.lastActivityAt);
  await copyVerified({
    from: sourcePath(location.storeRoot, file.sourcePath),
    to: storePath(file.target),
    bytes: file.bytes,
    sha256: file.sha256,
    modifiedAt: Number.isNaN(lastActivity) ? Date.now() : lastActivity,
  });
}

interface NextLedgerInput {
  preview: ImportPreview;
  directory: string;
  copied: readonly LedgerSession[];
  location: ImportSourceLocation;
  now: number;
}

function nextLedger(input: NextLedgerInput): ImportLedger {
  const { preview, directory, copied, location, now } = input;
  const previous = readLedger(directory);
  const items = importedSessionsOf(previous);
  for (const session of copied)
    items.set(session.sourceId, mergeFiles(items.get(session.sourceId), session));
  for (const id of preview.goneFromSource) {
    const kept = items.get(id);
    if (kept !== undefined) items.set(id, { ...kept, state: "source-gone" });
  }
  return {
    version: 1,
    source: { kind: AGENT_STORE_KIND, root: location.storeRoot },
    project: {
      sourceFolder: preview.row.sourceFolder,
      recordedDirectory: previous?.project.recordedDirectory ?? preview.row.recordedDirectory,
      directory,
      evidence: previous?.project.evidence ?? preview.row.evidence,
    },
    runs: [
      ...(previous?.runs ?? []),
      {
        kind: "import",
        at: new Date(now).toISOString(),
        client: `otherside ${OTHERSIDE_VERSION}`,
        previewDigest: preview.digest,
      },
    ],
    items: [...items.values()].sort((a, b) => a.sourceId.localeCompare(b.sourceId)),
    continuations: previous?.continuations ?? [],
  };
}

/** A refreshed session keeps the sidecar files the source has since pruned: they are still here. */
function mergeFiles(previous: LedgerSession | undefined, next: LedgerSession): LedgerSession {
  if (previous === undefined) return next;
  const current = new Set(next.files.map((file) => file.target));
  const kept = previous.files.filter((file) => !current.has(file.target));
  return { ...next, files: [...next.files, ...kept] };
}

function importResult(
  preview: ImportPreview,
  directory: string,
  copied: readonly LedgerSession[],
): ApplyResult {
  const count = (action: SessionPlan["action"]): number =>
    preview.sessions.filter((plan) => plan.action === action).length;
  const files = copied.flatMap((session) => session.files);
  return {
    directory,
    readOnly: preview.readOnly,
    imported: count("import"),
    refreshed: count("refresh") + count("replace"),
    unchanged: count("unchanged"),
    conflicts: count("conflict"),
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    unknownKinds: mergedUnknownKinds(preview.sessions),
  };
}
