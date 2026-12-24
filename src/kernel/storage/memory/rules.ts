import { type Dirent, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { type LoadPass, loadInstructionTree } from "@/kernel/storage/memory/tree.ts";
import type { MemoryFile, MemoryScope } from "@/kernel/storage/memory/types.ts";
import { canonicalize, isContainedWithin } from "@/kernel/storage/memory/walker.ts";

export interface RulesRequest {
  dir: string;
  scope: MemoryScope;
  pass: LoadPass;
  allowExternal: boolean;
}

/** Rules without a `paths:` key: they apply everywhere and load with the session. */
export function loadUnconditionalRules(request: RulesRequest): MemoryFile[] {
  return walkRules(request, new Set()).filter((file) => file.globs === undefined);
}

/**
 * Rules whose `paths:` globs match `targetPath`. Project rule globs are
 * relative to the directory holding `.otherside/`; user and managed rule
 * globs are relative to the working directory.
 */
export function loadMatchingRules(
  request: RulesRequest & { targetPath: string; globBase: string },
): MemoryFile[] {
  const relativeTarget = relative(request.globBase, request.targetPath);
  if (relativeTarget === "" || relativeTarget.startsWith("..") || isAbsolute(relativeTarget)) {
    return [];
  }
  return walkRules(request, new Set()).filter(
    (file) => file.globs !== undefined && matchesPathGlobs(file.globs, relativeTarget),
  );
}

/** The project directory a project rules dir belongs to: the parent of its `.otherside/`. */
export function projectDirOfRules(rulesDir: string): string {
  return dirname(dirname(rulesDir));
}

function walkRules(request: RulesRequest, visited: Set<string>): MemoryFile[] {
  const { dir, pass, allowExternal } = request;
  if (visited.has(dir)) return [];
  const resolvedDir = canonicalize(dir);
  visited.add(dir);
  visited.add(resolvedDir);
  if (!allowExternal && isLink(dir) && !isContainedWithin(resolvedDir, pass.cwd)) return [];

  let entries: Dirent[];
  try {
    entries = readdirSync(resolvedDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const out: MemoryFile[] = [];
  for (const entry of entries) {
    const entryPath = join(resolvedDir, entry.name);
    const resolvedEntry = canonicalize(entryPath);
    const kind = entryKind(entry, resolvedEntry);
    if (kind === null) continue;
    const leavesDir = resolvedEntry !== entryPath;
    if (leavesDir && !allowExternal && !isContainedWithin(resolvedEntry, pass.cwd)) continue;
    if (kind === "dir") {
      out.push(...walkRules({ ...request, dir: resolvedEntry }, visited));
      continue;
    }
    out.push(...loadInstructionTree({ ...request, path: resolvedEntry }));
  }
  return out;
}

function entryKind(entry: Dirent, resolvedEntry: string): "dir" | "rule" | null {
  let isDirectory = entry.isDirectory();
  let isFile = entry.isFile();
  if (entry.isSymbolicLink()) {
    try {
      const target = statSync(resolvedEntry);
      isDirectory = target.isDirectory();
      isFile = target.isFile();
    } catch {
      return null;
    }
  }
  if (isDirectory) return "dir";
  if (isFile && entry.name.endsWith(".md")) return "rule";
  return null;
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Gitignore-style matching: a pattern without an inner slash matches at any
 * depth, a leading slash anchors it, a match on a directory covers everything
 * inside it, and a later `!pattern` re-excludes.
 */
export function matchesPathGlobs(patterns: string[], relativePath: string): boolean {
  const candidates = pathAndParents(relativePath.split("\\").join("/"));
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith("!");
    const pattern = toGlob(negated ? raw.slice(1) : raw);
    if (pattern === null) continue;
    const glob = new Bun.Glob(pattern);
    if (candidates.some((candidate) => glob.match(candidate))) matched = !negated;
  }
  return matched;
}

function toGlob(pattern: string): string | null {
  let body = pattern.trim();
  if (body.length === 0 || body.startsWith("#")) return null;
  body = body.replace(/\/+$/, "");
  if (body.startsWith("/")) return body.slice(1);
  return body.includes("/") ? body : `**/${body}`;
}

function pathAndParents(path: string): string[] {
  const parts = path.split("/");
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}
