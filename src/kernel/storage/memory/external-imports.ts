import { loadConfigSync, projectConfigKey, updateConfig } from "@/kernel/config/config.ts";
import { findGitRoot } from "@/kernel/std/fs/git-root.ts";
import type { MemoryFile } from "@/kernel/storage/memory/types.ts";
import { canonicalize, isContainedWithin } from "@/kernel/storage/memory/walker.ts";

export type ExternalImportsDecision = "allowed" | "refused";

/** The project the decision is kept under: its repository root, else the directory itself. */
function decisionKey(cwd: string): string {
  const resolved = canonicalize(cwd);
  return projectConfigKey(findGitRoot(resolved) ?? resolved);
}

export function externalImportsDecision(cwd: string): ExternalImportsDecision | undefined {
  return loadConfigSync().projects?.[decisionKey(cwd)]?.externalInstructionImports;
}

/** Whether imports from the project's own instruction files may reach outside `cwd`. */
export function areExternalImportsAllowed(cwd: string): boolean {
  return externalImportsDecision(cwd) === "allowed";
}

export async function recordExternalImportsDecision(
  cwd: string,
  decision: ExternalImportsDecision,
): Promise<void> {
  const key = decisionKey(cwd);
  await updateConfig((cfg) => {
    cfg.projects = {
      ...cfg.projects,
      [key]: { ...cfg.projects?.[key], externalInstructionImports: decision },
    };
  });
}

/**
 * Files the project's own instruction files import from outside `cwd`. The
 * user's own instructions may always import from anywhere, so theirs never
 * count.
 */
export function externalImports(files: readonly MemoryFile[], cwd: string): MemoryFile[] {
  return files.filter(
    (file) =>
      file.scope !== "user" && file.parent !== undefined && !isContainedWithin(file.path, cwd),
  );
}
