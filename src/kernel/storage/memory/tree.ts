import { normalize } from "node:path";
import { isTextInstructionPath, parseInstruction } from "@/kernel/storage/memory/content.ts";
import {
  type InstructionExcludeMatcher,
  instructionExcludeMatcher,
} from "@/kernel/storage/memory/excludes.ts";
import type { MemoryFile, MemoryScope } from "@/kernel/storage/memory/types.ts";
import { canonicalize, isContainedWithin, readFileSafe } from "@/kernel/storage/memory/walker.ts";

export const MAX_IMPORT_DEPTH = 5;

/**
 * One load pass: paths already taken, the directory imports must stay
 * inside unless the project allowed otherwise, and the files a setting
 * asked to leave out.
 */
export interface LoadPass {
  processed: Set<string>;
  cwd: string;
  /** Imports from managed, project and local files may leave `cwd`. */
  externalImportsAllowed: boolean;
  isExcluded: InstructionExcludeMatcher;
}

export function newLoadPass(cwd: string, externalImportsAllowed: boolean): LoadPass {
  const resolved = canonicalize(cwd);
  return {
    processed: new Set(),
    cwd: resolved,
    externalImportsAllowed,
    isExcluded: instructionExcludeMatcher(resolved),
  };
}

/** A pass that starts from `pass`'s taken paths without adding to them. */
export function forkLoadPass(pass: LoadPass): LoadPass {
  return { ...pass, processed: new Set(pass.processed) };
}

export interface TreeRequest {
  path: string;
  scope: MemoryScope;
  pass: LoadPass;
  /** Imports may leave the working directory; user instructions always may. */
  allowExternal: boolean;
}

/**
 * An instruction file followed by the files its `@` imports pull in, each
 * import listed after the file that names it. Imports outside the working
 * directory load only when `allowExternal`; nesting stops at
 * MAX_IMPORT_DEPTH; a path already taken in this pass never loads twice.
 */
export function loadInstructionTree(request: TreeRequest): MemoryFile[] {
  return loadAtDepth(request, 0, undefined);
}

function loadAtDepth(
  request: TreeRequest,
  depth: number,
  parent: string | undefined,
): MemoryFile[] {
  const { path, scope, pass, allowExternal } = request;
  const key = normalize(path);
  if (pass.processed.has(key) || depth >= MAX_IMPORT_DEPTH) return [];
  if (pass.isExcluded(key, scope)) return [];
  const resolved = canonicalize(path);
  if (depth > 0 && !allowExternal && !isContainedWithin(resolved, pass.cwd)) return [];
  if (resolved !== key) {
    if (pass.processed.has(resolved)) return [];
    pass.processed.add(resolved);
  }
  pass.processed.add(key);

  if (!isTextInstructionPath(path)) return [];
  const raw = readFileSafe(path);
  if (raw === null) return [];
  const parsed = parseInstruction(raw, path);
  const content = parsed.content.trim();
  if (content.length === 0) return [];

  const file: MemoryFile = {
    path,
    content,
    scope,
    ...(parent !== undefined ? { parent } : {}),
    ...(parsed.globs !== undefined ? { globs: parsed.globs } : {}),
  };
  const out = [file];
  for (const importPath of parsed.importPaths) {
    if (!allowExternal && !isContainedWithin(importPath, pass.cwd)) continue;
    out.push(...loadAtDepth({ ...request, path: importPath }, depth + 1, path));
  }
  return out;
}
