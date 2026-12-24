import { realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import type { MemoryScope } from "@/kernel/storage/memory/types.ts";

/** Scopes the exclude setting may skip; managed policy and auto-memory always load. */
const EXCLUDABLE_SCOPES: ReadonlySet<MemoryScope> = new Set(["user", "project", "local"]);

const GLOB_START = /[*?{[]/;

export type InstructionExcludeMatcher = (path: string, scope: MemoryScope) => boolean;

/**
 * Matches instruction files against the `instructionFileExcludes` setting.
 * Patterns are globs over absolute paths; an absolute pattern also matches
 * through symbolic links in its directory part, so a pattern written against
 * a linked directory still catches the resolved path a file is read under.
 */
export function instructionExcludeMatcher(cwd: string): InstructionExcludeMatcher {
  const globs = expandPatterns(configuredPatterns(cwd)).map((pattern) => new Bun.Glob(pattern));
  if (globs.length === 0) return () => false;
  return (path, scope) => {
    if (!EXCLUDABLE_SCOPES.has(scope)) return false;
    const spelled = path.split("\\").join("/");
    return globs.some((glob) => glob.match(spelled));
  };
}

function configuredPatterns(cwd: string): string[] {
  try {
    return resolveConfig(cwd).instructionFileExcludes ?? [];
  } catch {
    return [];
  }
}

function expandPatterns(patterns: readonly string[]): string[] {
  const expanded = patterns.map((pattern) => pattern.split("\\").join("/")).filter(Boolean);
  for (const pattern of [...expanded]) {
    if (!isAbsolute(pattern)) continue;
    const globStart = pattern.search(GLOB_START);
    const staticPrefix = globStart === -1 ? pattern : pattern.slice(0, globStart);
    const directory = dirname(staticPrefix);
    let resolved: string;
    try {
      resolved = realpathSync(directory).split("\\").join("/");
    } catch {
      continue;
    }
    if (resolved !== directory) expanded.push(resolved + pattern.slice(directory.length));
  }
  return expanded;
}
