import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { isWindows } from "../proc/platform.ts";

export async function syncDirectory(path: string): Promise<void> {
  // Windows does not support fsync on directory handles; file data is synced separately.
  if (isWindows()) return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

const RENAME_RETRY_ATTEMPTS = 10;
const RENAME_RETRY_BACKOFF_MS = 25;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST"]);

export function chmodIfPosix(path: string, mode: number): void {
  if (isWindows()) return;
  try {
    chmodSync(path, mode);
  } catch {}
}

export function mkdirSecure(path: string, mode: number): void {
  mkdirSync(path, { recursive: true, mode: isWindows() ? undefined : mode });
}

export function writeFileSecure(path: string, data: string | Uint8Array, mode: number): void {
  writeFileSync(path, data, isWindows() ? undefined : { mode });
  chmodIfPosix(path, mode);
}

export function atomicWriteFileSync(path: string, data: string | Uint8Array, mode?: number): void {
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  const targetMode = mode ?? existingFileMode(path);
  try {
    writeFileSecure(tmp, data, targetMode);
    renameReplaceSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

function existingFileMode(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return 0o600;
    throw error;
  }
}

function isRetryableRenameError(error: unknown): boolean {
  if (!isWindows() || !(error instanceof Error)) return false;
  const code = Reflect.get(error, "code");
  return typeof code === "string" && RETRYABLE_RENAME_CODES.has(code);
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameReplaceSync(source: string, dest: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(source, dest);
      return;
    } catch (error) {
      if (!isRetryableRenameError(error) || attempt > RENAME_RETRY_ATTEMPTS) throw error;
      if (attempt === RENAME_RETRY_ATTEMPTS) {
        try {
          unlinkSync(dest);
        } catch {}
      }
      sleepSyncMs(RENAME_RETRY_BACKOFF_MS);
    }
  }
}
