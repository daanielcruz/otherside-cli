import { dirname, isAbsolute, normalize, parse, resolve, sep } from "node:path";
import { systemPolicyDir } from "@/kernel/permissions/persist.ts";
import {
  hasOwnInstructions,
  loadDirectoryFiles,
  loadFallbackInstructions,
  loadSessionInstructions,
  projectRulesDir,
  userRulesDir,
} from "@/kernel/storage/memory/loader.ts";
import { loadMatchingRules } from "@/kernel/storage/memory/rules.ts";
import { newLoadPass } from "@/kernel/storage/memory/tree.ts";
import type { MemoryFile } from "@/kernel/storage/memory/types.ts";
import { canonicalize, canonicalizeDir, walkAncestors } from "@/kernel/storage/memory/walker.ts";

/** Directories strictly below `cwd` down to the one holding `targetPath`, outermost first. */
function directoriesBelowCwd(targetPath: string, cwd: string): string[] {
  const dirs: string[] = [];
  let current = dirname(targetPath);
  const root = parse(current).root;
  while (current !== cwd && current !== root) {
    if (current.startsWith(`${cwd}${sep}`)) dirs.push(current);
    current = dirname(current);
  }
  return dirs.reverse();
}

/**
 * Instruction files that apply to `filePath` beyond those a session at `cwd`
 * starts with: managed and user rules whose globs match it; for each
 * directory between `cwd` and the file, that directory's own files (its
 * fallback instruction file when the session uses fallbacks and the
 * directory has none of its own); then the matching conditional rules of
 * `cwd` and its ancestors. A file outside `cwd` pulls in nothing.
 */
export function loadNestedMemoryForPath(filePath: string, cwd: string): MemoryFile[] {
  const cwdResolved = canonicalize(cwd);
  const absolute = isAbsolute(filePath) ? normalize(filePath) : resolve(cwd, filePath);
  const targetPath = canonicalizeDir(absolute);
  if (!targetPath.startsWith(`${cwdResolved}${sep}`)) return [];

  // Files below the working directory never import from outside it.
  const pass = newLoadPass(cwdResolved, false);
  const globalRules = (dir: string, scope: "managed" | "user") =>
    loadMatchingRules({
      dir,
      scope,
      pass,
      allowExternal: scope === "user",
      targetPath,
      globBase: cwdResolved,
    });
  const out = [
    ...globalRules(projectRulesDir(systemPolicyDir()), "managed"),
    ...globalRules(userRulesDir(), "user"),
  ];
  const { usesFallback } = loadSessionInstructions(cwdResolved);
  for (const dir of directoriesBelowCwd(targetPath, cwdResolved)) {
    const files = loadDirectoryFiles(dir, pass, { includeCheckedIn: true, targetPath });
    if (usesFallback && !hasOwnInstructions(files)) loadFallbackInstructions(dir, files, pass);
    out.push(...files.instructions, ...files.local, ...files.rules);
  }
  for (const dir of walkAncestors(cwdResolved)) {
    out.push(
      ...loadMatchingRules({
        dir: projectRulesDir(dir),
        scope: "project",
        pass,
        allowExternal: false,
        targetPath,
        globBase: dir,
      }),
    );
  }
  return out;
}
