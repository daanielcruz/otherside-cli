import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import { projectSettingsPath } from "@/kernel/config/scope.ts";
import { gitAncestorRoot } from "@/kernel/std/fs/paths.ts";

const GIT_ANSWER_TIMEOUT_MS = 1500;

export type LocalSettingsTracking = "tracked" | "untracked" | "unknown";

const answers = new Map<string, { stamp: string; tracking: LocalSettingsTracking }>();

/**
 * Whether git tracks `dir`'s local settings file, which then belongs to the
 * repository rather than to the person. Git is asked once per folder, and again
 * only when the file or the repository's index changes; a missing file, or one
 * outside any repository, is untracked, and "unknown" is git failing to answer.
 */
export function localSettingsTracking(dir: string): LocalSettingsTracking {
  const file = projectSettingsPath(dir, "local");
  const fileStamp = statStamp(file);
  if (fileStamp === null) return "untracked";
  const repositoryRoot = gitAncestorRoot(dir);
  if (repositoryRoot === null) return "untracked";
  const stamp = `${fileStamp}|${statStamp(indexPath(repositoryRoot)) ?? "none"}`;
  const known = answers.get(dir);
  if (known?.stamp === stamp) return known.tracking;
  const tracking = askGitWhetherTracked(dir, file);
  answers.set(dir, { stamp, tracking });
  return tracking;
}

function askGitWhetherTracked(dir: string, file: string): LocalSettingsTracking {
  const result = spawnSync(
    "git",
    [
      "-c",
      `core.hooksPath=${devNull}`,
      "-c",
      "core.fsmonitor=",
      "ls-files",
      "--error-unmatch",
      "--",
      file,
    ],
    {
      cwd: dir,
      stdio: ["ignore", "ignore", "ignore"],
      timeout: GIT_ANSWER_TIMEOUT_MS,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  if (result.status === 0) return "tracked";
  return result.status === 1 ? "untracked" : "unknown";
}

function indexPath(repositoryRoot: string): string {
  const dotGit = join(repositoryRoot, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return join(dotGit, "index");
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (pointer?.[1]) return join(resolve(repositoryRoot, pointer[1]), "index");
  } catch {}
  return join(dotGit, "index");
}

function statStamp(path: string): string | null {
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    return stats ? `${stats.mtimeMs}:${stats.size}:${stats.ino}` : null;
  } catch {
    return null;
  }
}
