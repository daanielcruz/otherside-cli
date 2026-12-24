import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

function readGitFile(gitPath: string): string | null {
  try {
    const info = statSync(gitPath);
    if (!info.isFile()) return null;
    return readFileSync(gitPath, "utf8");
  } catch {
    return null;
  }
}

function extractGitDirRef(content: string): string | null {
  const line = content.split("\n").find((l) => l.startsWith("gitdir:"));
  if (!line) return null;
  return line.slice("gitdir:".length).trim();
}

function resolveMainRepoFromGitDir(gitdirRef: string, cwd: string): string | null {
  const absoluteGitDir = isAbsolute(gitdirRef) ? gitdirRef : resolve(cwd, gitdirRef);
  const segments = absoluteGitDir.split("/");
  const worktreesIdx = segments.lastIndexOf("worktrees");
  if (worktreesIdx <= 0) return null;
  const gitDirIdx = worktreesIdx - 1;
  if (segments[gitDirIdx] !== ".git") return null;
  return segments.slice(0, gitDirIdx).join("/");
}

/** The main checkout of the linked worktree at `projectDir`, or null when it is not one. */
export function locateWorktreeMainRepo(projectDir: string): string | null {
  const gitPath = join(projectDir, ".git");
  const content = readGitFile(gitPath);
  if (!content) return null;
  const gitdirRef = extractGitDirRef(content);
  if (!gitdirRef) return null;
  return resolveMainRepoFromGitDir(gitdirRef, dirname(gitPath));
}
