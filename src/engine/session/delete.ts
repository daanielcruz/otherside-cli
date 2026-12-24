import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { forgetDeletedSession } from "@/engine/import/forget.ts";
import { sessionDiscoveryRoots } from "@/engine/session/paths.ts";
import {
  claimSession,
  liveSessionEntry,
  releaseSession,
  type SessionClient,
  type SessionRegistryEntry,
} from "@/engine/session/registry.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";

/** Folders under the config root that keep one entry per session, named by its id. */
const SESSION_KEYED_DIRS = ["file-history", "tasks", "debug", "image-cache"] as const;
/** A session id names files and folders directly, so it must be one plain path segment. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export type SessionDeletion =
  | { deleted: true; removed: string[] }
  | { deleted: false; holder: SessionRegistryEntry };

export interface SessionDeletionRequest {
  sessionId: string;
  client: SessionClient;
  clientName: string | null;
}

/**
 * Removes a session and everything stored under its id: its transcript in every
 * project folder, the folder beside it (subagent transcripts, tool results,
 * workflows, queued notices), and its entries in file history, task lists, debug
 * logs and the pasted-image cache, and any import ledger's mention of it. Project memory, worktrees and other sessions are
 * never touched. A session any running process holds, this one included, is refused;
 * the claim taken for the deletion keeps every other process out until it is done.
 */
export async function deleteSession(request: SessionDeletionRequest): Promise<SessionDeletion> {
  const { sessionId } = request;
  if (!SESSION_ID_PATTERN.test(sessionId)) throw new Error(`Not a session id: ${sessionId}`);
  const live = liveSessionEntry(sessionId);
  if (live !== null) return { deleted: false, holder: live };
  const claim = claimSession({ ...request, cwd: configRoot() });
  if (!claim.claimed) return { deleted: false, holder: claim.holder };
  try {
    const owned = ownedPaths(sessionId);
    const failures: string[] = [];
    for (const path of owned)
      await rm(path, { recursive: true, force: true }).catch(() => failures.push(path));
    if (failures.length > 0) throw new Error(`Could not remove ${failures.join(", ")}`);
    await forgetDeletedSession(sessionId);
    return { deleted: true, removed: owned };
  } finally {
    releaseSession(sessionId);
  }
}

/** Every path stored under the session's id, transcripts first, that exists now. */
export function ownedPaths(sessionId: string): string[] {
  const transcripts: string[] = [];
  const folders: string[] = [];
  for (const root of sessionDiscoveryRoots()) {
    for (const project of readdirQuietly(root)) {
      transcripts.push(join(root, project, `${sessionId}.jsonl`));
      folders.push(join(root, project, sessionId));
    }
  }
  const keyed = SESSION_KEYED_DIRS.map((dir) => join(configRoot(), dir, sessionId));
  return [...transcripts, ...folders, ...keyed].filter((path) => existsSync(path));
}

function readdirQuietly(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
