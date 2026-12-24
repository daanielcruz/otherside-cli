import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";

// Whether the directory a Git command runs in could make Git take files planted
// in its tree for a repository: a directory holding HEAD, objects or refs
// outside a `.git`, or a `.git` that points inside the tree, outside any `.git`
// directory, or nowhere. The repository's configuration is not read.

export type GitRepositoryConcern =
  | { kind: "unreadable" | "bare layout" | "redirect"; path: string }
  | { kind: "planted files" };

const MAX_POINTER_BYTES = 4096;

/** Why a Git command in that repository asks, as told to the user. */
export function gitRepositoryConcernReason(concern: GitRepositoryConcern): string {
  switch (concern.kind) {
    case "unreadable":
      return `This repository's Git files could not be checked (${concern.path})`;
    case "bare layout":
      return `This directory holds Git repository files outside a .git directory (${concern.path})`;
    case "redirect":
      return `This directory's .git points where its Git files could have been planted (${concern.path})`;
    case "planted files":
      return "This command writes Git's own files (HEAD, objects, refs or hooks) and runs Git";
  }
}

/** A file's text, null when it does not exist, or a concern when it cannot be read. */
function readBounded(path: string, limit: number): string | null | GitRepositoryConcern {
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > limit) return { kind: "unreadable", path };
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    return { kind: "unreadable", path };
  }
}

function isConcern(value: unknown): value is GitRepositoryConcern {
  return typeof value === "object" && value !== null && "kind" in value;
}

type Presence = "yes" | "no" | "unknown";

function pathKind(path: string): "file" | "directory" | "none" | "unknown" {
  try {
    const stats = statSync(path);
    if (stats.isDirectory()) return "directory";
    return stats.isFile() ? "file" : "unknown";
  } catch (error) {
    return isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR") ? "none" : "unknown";
  }
}

function followsToDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isSymbolicLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// Git's test for a repository directory: an object store, a refs directory,
// and a HEAD that is a symbolic ref into refs/ or an object name.
function isGitDirectory(path: string): Presence {
  if (!followsToDirectory(join(path, "objects")) || !followsToDirectory(join(path, "refs"))) {
    return "no";
  }
  const head = join(path, "HEAD");
  if (isSymbolicLink(head)) {
    try {
      return readlinkSync(head).startsWith("refs/") ? "yes" : "unknown";
    } catch {
      return "unknown";
    }
  }
  const text = readBounded(head, MAX_POINTER_BYTES);
  if (typeof text !== "string") return text === null ? "no" : "unknown";
  return isRepositoryHead(text) ? "yes" : "unknown";
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(path: string, root: string): boolean {
  const child = relative(root, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

// A `.git` that names a directory inside the tree being checked, or one not
// named `.git`, may point at files planted with the tree.
function plantableTarget(target: string, start: string): GitRepositoryConcern | "trusted" | null {
  let canonical: string;
  try {
    canonical = realpathSync(target);
  } catch {
    return { kind: "redirect", path: target };
  }
  const inTree = isInside(canonical.toLowerCase(), start.toLowerCase());
  const namedGit = canonical.split(sep).some((part) => part.toLowerCase() === ".git");
  if (inTree || !namedGit) return { kind: "redirect", path: target };
  return hasRepositoryHead(canonical) ? "trusted" : null;
}

function hasRepositoryHead(gitDir: string): boolean {
  const head = join(gitDir, "HEAD");
  if (isSymbolicLink(head)) return false;
  const text = readBounded(head, MAX_POINTER_BYTES);
  return typeof text === "string" && isRepositoryHead(text);
}

function isRepositoryHead(text: string): boolean {
  return /^ref:[ \t]*refs\//.test(text) || /^[0-9a-f]{40}(?:[0-9a-f]{24})?\s*$/.test(text);
}

// The `.git` in `directory`: trusted when it is a repository directory of its
// own (not a linked work tree's) or points at one outside the tree.
function dotGitStanding(directory: string, start: string): GitRepositoryConcern | "trusted" | null {
  const dotGit = join(directory, ".git");
  if (isSymbolicLink(dotGit)) {
    try {
      return plantableTarget(resolve(directory, readlinkSync(dotGit)), start);
    } catch {
      return { kind: "redirect", path: dotGit };
    }
  }
  const kind = pathKind(dotGit);
  if (kind === "directory") {
    const own = pathKind(join(dotGit, "commondir")) === "none";
    return own && isGitDirectory(dotGit) === "yes" ? "trusted" : null;
  }
  if (kind !== "file") return null;
  const text = readBounded(dotGit, MAX_POINTER_BYTES);
  if (typeof text !== "string") return { kind: "unreadable", path: dotGit };
  if (text.includes("\0")) return { kind: "redirect", path: dotGit };
  if (!text.startsWith("gitdir: ")) return null;
  return plantableTarget(resolve(directory, text.slice(8).replace(/[\r\n]+$/, "")), start);
}

function hasBareRepositoryFiles(directory: string): boolean {
  const head = join(directory, "HEAD");
  const headIsFile = isSymbolicLink(head) || pathKind(head) === "file";
  return (
    headIsFile || ["objects", "refs"].some((name) => pathKind(join(directory, name)) !== "none")
  );
}

/**
 * What in `directory` makes a Git command there need the user, or null. Git
 * takes a directory holding HEAD, objects or refs for a bare repository, and so
 * would take files planted in the tree; such a directory, between where Git
 * starts and the first trusted `.git`, asks.
 */
export function gitRepositoryConcernAt(directory: string): GitRepositoryConcern | null {
  const start = realOrSelf(directory);
  const own = dotGitStanding(start, start);
  if (own === "trusted") return null;
  if (own !== null) return own;
  for (let current = start; ; ) {
    if (hasBareRepositoryFiles(current)) return { kind: "bare layout", path: current };
    const parent = dirname(current);
    if (parent === current) return null;
    const standing = dotGitStanding(parent, start);
    if (standing === "trusted") return null;
    if (standing !== null) return standing;
    current = parent;
  }
}
