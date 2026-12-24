import { homedir } from "node:os";
import { resolve } from "node:path";
import { checkoutRootOf } from "@/kernel/config/checkout-root.ts";
import {
  loadConfigSync,
  projectConfigKey,
  type UserConfig,
  updateConfig,
} from "@/kernel/config/config.ts";
import { projectSettingsPath, userSettingsPath } from "@/kernel/config/scope.ts";
import {
  type LocalSettingsTracking,
  localSettingsTracking,
} from "@/kernel/config/tracked-settings.ts";
import { canonicalizeCwd, gitAncestorRoot } from "@/kernel/std/fs/paths.ts";
import { getRuntimeKind, type RuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

/** Runs with a person attached; a run with nobody to ask treats its folder as trusted. */
const GATED_RUNTIME_KINDS: ReadonlySet<RuntimeKind> = new Set(["interactive", "acp"]);

export type FolderSettingsFile = "project" | "local";

/** Where a folder's trust is kept: the checkout it belongs to, else the folder itself. */
export function trustKeyFor(dir: string): string {
  const treeRoot = gitAncestorRoot(canonicalizeCwd(resolve(dir)));
  return projectConfigKey(treeRoot === null ? dir : checkoutRootOf(treeRoot));
}

/** The home folder is trusted for one session at a time and never covers what is under it. */
const trustedThisSession = new Set<string>();

function homeKey(): string {
  return projectConfigKey(homedir());
}

/** Whether `dir` is the home folder itself, whose trust lasts for this session only. */
export function isHomeFolder(dir: string): boolean {
  return projectConfigKey(dir) === homeKey();
}

/**
 * Whether `dir` is trusted: its checkout's trust (the main checkout's, for a
 * linked worktree), else a trusted folder between `dir` and the top of its
 * working tree; outside a repository, any trusted folder above it.
 */
export function isPathTrusted(dir: string): boolean {
  const config = loadConfigSync();
  if (ownKeyTrusted(config.projects, trustKeyFor(dir))) return true;
  const treeRoot = gitAncestorRoot(canonicalizeCwd(resolve(dir)));
  const boundary = treeRoot === null ? null : projectConfigKey(treeRoot);
  const home = homeKey();
  let currentPath = projectConfigKey(dir);
  while (true) {
    if (currentPath !== home && projectTrustAccepted(config.projects, currentPath)) return true;
    if (currentPath === boundary) return false;
    const parentPath = projectConfigKey(resolve(currentPath, ".."));
    if (parentPath === currentPath) return false;
    currentPath = parentPath;
  }
}

/** Whether `dir` is trusted through the flag kept for its own key, not through a folder above it. */
export function isOwnKeyTrusted(dir: string): boolean {
  return ownKeyTrusted(loadConfigSync().projects, trustKeyFor(dir));
}

function ownKeyTrusted(projects: UserConfig["projects"] | undefined, ownKey: string): boolean {
  return trustedThisSession.has(ownKey) || projectTrustAccepted(projects, ownKey);
}

/** The stored keys `key` names: itself, and on Windows the legacy mixed-case spellings of it. */
function storedKeysOf(projects: UserConfig["projects"] | undefined, key: string): string[] {
  if (!projects) return [];
  // Read legacy mixed-case keys written before trust keys were lowercased.
  if (process.platform === "win32") {
    return Object.keys(projects).filter((stored) => stored.toLowerCase() === key);
  }
  return key in projects ? [key] : [];
}

function projectTrustAccepted(projects: UserConfig["projects"] | undefined, key: string): boolean {
  return storedKeysOf(projects, key).some((stored) => projects?.[stored]?.trustAccepted === true);
}

/** Trusts `dir` where its trust is kept; the home folder only for this session. */
export async function setPathTrusted(dir: string): Promise<void> {
  const trustedPath = trustKeyFor(dir);
  if (isHomeFolder(dir)) {
    trustedThisSession.add(trustedPath);
    return;
  }
  await updateConfig((cfg) => {
    const existing = cfg.projects?.[trustedPath];
    if (existing?.trustAccepted === true) return;
    cfg.projects = {
      ...cfg.projects,
      [trustedPath]: {
        ...existing,
        trustAccepted: true,
      },
    };
  });
}

/** Trusts `dir` for this session alone, for when its trust cannot be saved. */
export function trustForThisSession(dir: string): void {
  trustedThisSession.add(trustKeyFor(dir));
}

/**
 * Stops trusting `dir` where its trust is kept, this session's trust of the home
 * folder included. A trusted folder above the key keeps its trust.
 */
export async function clearPathTrusted(dir: string): Promise<void> {
  const trustedPath = trustKeyFor(dir);
  trustedThisSession.delete(trustedPath);
  if (!hasStoredTrustFlag(loadConfigSync().projects, trustedPath)) return;
  await updateConfig((cfg) => {
    for (const stored of storedKeysOf(cfg.projects, trustedPath)) {
      const entry = cfg.projects?.[stored];
      if (entry?.trustAccepted === undefined) continue;
      const { trustAccepted: _cleared, ...rest } = entry;
      cfg.projects = { ...cfg.projects, [stored]: rest };
    }
  });
}

/** A folder whose trust is decided: kept in the user's config, or given for this session only. */
export interface TrustDecision {
  /** The key the decision is kept under. */
  folder: string;
  trusted: boolean;
  sessionOnly: boolean;
}

/** Every trust decision this process knows of, the saved ones first, in the order they were saved. */
export function trustDecisions(): TrustDecision[] {
  const saved = Object.entries(loadConfigSync().projects ?? {}).flatMap(
    ([folder, entry]): TrustDecision[] =>
      entry.trustAccepted === undefined || trustedThisSession.has(folder)
        ? []
        : [{ folder, trusted: entry.trustAccepted, sessionOnly: false }],
  );
  const session = [...trustedThisSession].map(
    (folder): TrustDecision => ({ folder, trusted: true, sessionOnly: true }),
  );
  return [...saved, ...session];
}

function hasStoredTrustFlag(projects: UserConfig["projects"] | undefined, key: string): boolean {
  return storedKeysOf(projects, key).some(
    (stored) => projects?.[stored]?.trustAccepted !== undefined,
  );
}

/** Whether what `dir`'s own files carry is held back in this run until the folder is trusted. */
export function isFolderContentHeld(dir: string): boolean {
  return GATED_RUNTIME_KINDS.has(getRuntimeKind()) && !isPathTrusted(dir);
}

/**
 * How a local settings file git cannot answer for is counted: as the
 * repository's for settings, as the person's own for permission rules.
 */
export type UnknownTracking = Exclude<LocalSettingsTracking, "unknown">;

/**
 * The settings files of `dir` that are the folder's own, and so held back while
 * it is untrusted: the project file, and the local file only when git tracks it
 * (an untracked local file holds the person's own answers).
 */
export function folderOwnSettingsFiles(
  dir: string,
  unknownTracking: UnknownTracking = "tracked",
): FolderSettingsFile[] {
  const tracking = localSettingsTracking(dir);
  const tracked = tracking === "unknown" ? unknownTracking === "tracked" : tracking === "tracked";
  const files: FolderSettingsFile[] = tracked ? ["project", "local"] : ["project"];
  const personalPath = projectConfigKey(userSettingsPath());
  return files.filter((file) => projectConfigKey(projectSettingsPath(dir, file)) !== personalPath);
}

/** The settings files of `dir` held back in this run; none once the folder is trusted. */
export function heldSettingsFiles(
  dir: string,
  unknownTracking: UnknownTracking = "tracked",
): FolderSettingsFile[] {
  return isFolderContentHeld(dir) ? folderOwnSettingsFiles(dir, unknownTracking) : [];
}
