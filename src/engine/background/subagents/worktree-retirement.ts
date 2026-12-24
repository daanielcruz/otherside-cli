import { subscribeCompletion } from "@/engine/background/tasks/background.ts";
import { SHELLS } from "@/engine/tools/builtins/background.ts";
import { startsWithDir } from "@/kernel/std/fs/paths.ts";
import type { WorktreeLease } from "./worktree-lease.ts";
import type { Worktree } from "./worktree-removal.ts";

function commandRunsIn(directory: string): boolean {
  return [...SHELLS.values()].some(
    ({ status, cwd }) => status === "running" && cwd !== undefined && startsWithDir(cwd, directory),
  );
}

function waitForCommandsToLeave(directory: string): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = subscribeCompletion(() => {
      if (commandRunsIn(directory)) return;
      unsubscribe();
      resolve();
    });
  });
}

interface LeftWorktree {
  worktree: Worktree;
  lease: WorktreeLease | null;
  /** Whether a later run took the worktree over; it then stays. */
  isTakenOver?: () => boolean;
}

/**
 * Cleans up the worktree of a run that ended, which keeps it when it holds changes.
 * A command that passed to the run's caller may still be working there: the
 * worktree then stays leased until that command ends, and this answers undefined.
 */
export async function retireWorktree({
  worktree,
  lease,
  isTakenOver = () => false,
}: LeftWorktree): Promise<boolean | undefined> {
  const cleanUp = async (): Promise<boolean> => {
    // Released first, so the fail-closed guard doesn't block our own removal.
    if (lease !== null) await lease.release();
    return (await worktree.cleanup()).deleted;
  };
  if (!commandRunsIn(worktree.path)) return cleanUp();
  void waitForCommandsToLeave(worktree.path)
    .then(() => (isTakenOver() ? false : cleanUp()))
    .catch(() => false);
  return undefined;
}
