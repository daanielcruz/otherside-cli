import { join } from "node:path";
import { ensureRemoteHome, remoteHome } from "@/backend/shared/paths.ts";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";

const LOCK_TARGET = "account_trust";

let held = false;

/**
 * Runs a synchronous read-modify-write of the account key, the pending root or
 * the credential while every other CLI process on this home waits. A section
 * nested inside another runs under the lock the outer one already holds, so
 * one revocation can erase all three without another process writing between.
 */
export function withAccountTrustLock<T>(section: () => T): T {
  if (held) return section();
  ensureRemoteHome();
  return withFileLockSync(join(remoteHome(), LOCK_TARGET), () => {
    held = true;
    try {
      return section();
    } finally {
      held = false;
    }
  });
}
