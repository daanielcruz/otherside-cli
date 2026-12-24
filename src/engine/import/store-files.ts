import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm, rmdir, utimes } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { chmodIfPosix, mkdirSecure } from "@/kernel/std/fs/secure-fs.ts";

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const COPY_CHUNK_BYTES = 1_048_576;

export class ImportCopyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportCopyError";
  }
}

/** A path in this client's store, refused when it would land anywhere else. */
export function storePath(target: string): string {
  const root = resolve(configRoot());
  const absolute = resolve(root, target);
  const inside = relative(root, absolute);
  if (inside.length === 0 || inside.startsWith("..") || isAbsolute(inside)) {
    throw new ImportCopyError(`refused to write outside this client's store: ${target}`);
  }
  return absolute;
}

/** A path under the source root, refused when it would read anywhere else. */
export function sourcePath(root: string, path: string): string {
  const absolute = resolve(path);
  const inside = relative(resolve(root), absolute);
  if (inside.length === 0 || inside.startsWith("..") || isAbsolute(inside)) {
    throw new ImportCopyError(`refused to read outside the source store: ${path}`);
  }
  return absolute;
}

export interface CopyRequest {
  readonly from: string;
  /** Absolute target inside this client's store. */
  readonly to: string;
  /** Copy exactly this many bytes from the start of the source. */
  readonly bytes: number;
  /** What those bytes must hash to; anything else means the source changed. */
  readonly sha256: string;
  readonly modifiedAt: number;
}

/**
 * Copies the first `bytes` of a file through a temporary name and a rename, with
 * private modes, refusing the copy when the bytes no longer hash to what the
 * preview saw. The source is opened read-only and never followed through a link.
 */
export async function copyVerified(request: CopyRequest): Promise<void> {
  mkdirSecure(dirname(request.to), PRIVATE_DIR_MODE);
  const temporary = `${request.to}.import.${process.pid}.${Date.now()}`;
  const source = await open(request.from, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const target = await open(temporary, "wx", PRIVATE_FILE_MODE);
    try {
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(Math.min(COPY_CHUNK_BYTES, Math.max(request.bytes, 1)));
      let position = 0;
      while (position < request.bytes) {
        const want = Math.min(buffer.length, request.bytes - position);
        const { bytesRead } = await source.read(buffer, 0, want, position);
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await target.write(chunk);
        position += bytesRead;
      }
      await target.sync();
      if (position !== request.bytes || hash.digest("hex") !== request.sha256) {
        throw new ImportCopyError(`the source changed while it was copied: ${request.from}`);
      }
    } finally {
      await target.close();
    }
    chmodIfPosix(temporary, PRIVATE_FILE_MODE);
    const at = new Date(request.modifiedAt);
    await utimes(temporary, at, at);
    await rename(temporary, request.to);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  } finally {
    await source.close();
  }
}

/** SHA-256 of a whole file in this client's store, or null when it is gone. */
export async function hashStoreFile(path: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(COPY_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/** Removes `dir` and each parent up to `stop` while they are empty. */
export async function removeEmptyDirectories(dir: string, stop: string): Promise<void> {
  let current = resolve(dir);
  const boundary = resolve(stop);
  while (current.startsWith(`${boundary}${sep}`)) {
    try {
      await rmdir(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}
