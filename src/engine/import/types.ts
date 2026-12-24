import type { DirectoryEvidence } from "./directory-evidence.ts";

/** Where an import source keeps its data on this machine. */
export interface ImportSourceLocation {
  /** The store folder: its `projects/` holds one folder per project. */
  readonly storeRoot: string;
  /** The source's own app-state file, read only for its project paths. */
  readonly configFile: string;
}

/** What is known about the directory a project lives in. */
export type DirectoryState = "found" | "missing" | "guess" | "ambiguous" | "unknown";

/** Where a project stands against what was already imported. */
export type RowStatus = "new" | "imported" | "updated" | "undone" | "nothing";

/** One session file found in a source project folder, read by its head only. */
export interface SourceSession {
  readonly id: string;
  /** Absolute path of the `.jsonl`. */
  readonly path: string;
  readonly bytes: number;
  /** Bytes of the session's own folder (subagents, spilled results). */
  readonly sidecarBytes: number;
  readonly modifiedAt: number;
  readonly firstCwd: string | null;
  readonly startedAt: number | null;
}

/** One row of the import menu: a project found in the source store. */
export interface ImportRow {
  /** Stable handle: the directory when known, otherwise the source folder name. */
  readonly id: string;
  readonly sourceFolder: string;
  /** The directory the source recorded, before any move the user made here. */
  readonly recordedDirectory: string | null;
  /** Where the project lives now, as far as it is known. */
  readonly directory: string | null;
  readonly directoryState: DirectoryState;
  readonly evidence: DirectoryEvidence;
  /** Paths the folder name could spell when more than one exists. */
  readonly candidates: readonly string[];
  readonly sessions: readonly SourceSession[];
  readonly totalBytes: number;
  readonly firstAt: number | null;
  readonly lastAt: number | null;
  readonly memoryNotes: number;
  readonly status: RowStatus;
  readonly importedSessions: number;
  /** Sessions new at the source or grown since they were imported. */
  readonly pendingSessions: number;
  /** Days until the source's own retention removes its oldest session. */
  readonly oldestExpiresInDays: number | null;
}
