import { existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { isWindows } from "@/kernel/std/proc/platform.ts";
import type { DirectoryEvidence } from "./directory-evidence.ts";
import { storeFolderMatches, storeFolderNameFor } from "./source.ts";
import type { DirectoryState } from "./types.ts";

export interface ResolvedDirectory {
  directory: string | null;
  state: DirectoryState;
  evidence: DirectoryEvidence;
  candidates: string[];
}

/** Directories a probe lists before it gives up on a folder name. */
const PROBE_DIRECTORY_BUDGET = 256;
const PROBE_MAX_HITS = 2;

const UNKNOWN: ResolvedDirectory = {
  directory: null,
  state: "unknown",
  evidence: "none",
  candidates: [],
};

/** A directory recorded by a session: found or missing on disk. */
export function recordedDirectory(directory: string): ResolvedDirectory {
  return {
    directory,
    state: existsSync(directory) ? "found" : "missing",
    evidence: "session-cwd",
    candidates: [],
  };
}

/**
 * A folder with no session naming its directory: a project path the store's
 * app state lists under the same folder name, else the one existing path the
 * name can spell on disk, offered as a guess.
 */
export async function resolveFolderDirectory(
  folder: string,
  configuredPaths: readonly string[],
): Promise<ResolvedDirectory> {
  const configured = configuredPaths.filter((path) => storeFolderMatches(path, folder));
  if (configured.length === 1 && configured[0] !== undefined) {
    const directory = configured[0];
    return {
      directory,
      state: existsSync(directory) ? "found" : "missing",
      evidence: "config-key",
      candidates: [],
    };
  }
  if (configured.length > 1) {
    return { directory: null, state: "ambiguous", evidence: "config-key", candidates: configured };
  }
  const hits = await probeFolderName(folder);
  if (hits.length === 1 && hits[0] !== undefined) {
    return { directory: hits[0], state: "guess", evidence: "probe", candidates: hits };
  }
  if (hits.length > 1) {
    return { directory: null, state: "ambiguous", evidence: "probe", candidates: hits };
  }
  return UNKNOWN;
}

interface ProbeStep {
  directory: string;
  rest: string;
}

/** Existing directories whose folder name equals `folder`, walking from the root one name at a time. */
export async function probeFolderName(folder: string): Promise<string[]> {
  if (isWindows() || !folder.startsWith("-")) return [];
  const hits: string[] = [];
  const pending: ProbeStep[] = [{ directory: sep, rest: folder.slice(1) }];
  let budget = PROBE_DIRECTORY_BUDGET;
  while (pending.length > 0 && hits.length < PROBE_MAX_HITS && budget > 0) {
    const step = pending.pop();
    if (step === undefined) break;
    let entries: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[];
    try {
      entries = await readdir(step.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    budget -= 1;
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const spelled = storeFolderNameFor(entry.name);
      if (!step.rest.startsWith(spelled)) continue;
      const path = join(step.directory, entry.name);
      if (step.rest.length === spelled.length) {
        if (isDirectory(path)) hits.push(path);
      } else if (step.rest[spelled.length] === "-") {
        pending.push({ directory: path, rest: step.rest.slice(spelled.length + 1) });
      }
    }
  }
  return hits.sort();
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
