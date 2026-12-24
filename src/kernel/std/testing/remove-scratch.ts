import { rmSync } from "node:fs";

const RELEASE_LIMIT_MS = 10_000;
const RETRY_MS = 25;

/**
 * Removes a test's scratch folder. Windows refuses while a process a test just
 * stopped still has the folder open, for a moment after the process is gone, so a
 * refusal is tried again until the limit.
 */
export function removeScratch(path: string): void {
  const deadline = Date.now() + RELEASE_LIMIT_MS;
  for (;;) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      if (process.platform !== "win32" || Date.now() > deadline) throw error;
      Bun.sleepSync(RETRY_MS);
    }
  }
}
