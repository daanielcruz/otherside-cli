import { constants } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";

/** A regular file held open: its size when opened, bounded reads, and a whole read. */
export interface RegularFile {
  readonly size: number;
  /** Up to `length` bytes from `position`; fewer only at the end of the file. */
  readAt(position: number, length: number): Promise<Buffer>;
  readAll(): Promise<Buffer>;
}

/** Nonblocking open and a second type check also reject a file replaced by a FIFO. */
export async function withRegularFile<T>(
  path: string,
  signal: AbortSignal | undefined,
  use: (file: RegularFile) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  if (!(await stat(path)).isFile()) throw new Error("Input must be a regular file");
  signal?.throwIfAborted();
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error("Input must be a regular file");
    signal?.throwIfAborted();
    return await use(openedFile(handle, opened.size, signal));
  } finally {
    await handle.close();
  }
}

// Positioned reads leave the handle's own position at the start, so a whole
// read after any number of bounded reads still returns the entire file.
function openedFile(handle: FileHandle, size: number, signal?: AbortSignal): RegularFile {
  return {
    size,
    async readAt(position, length) {
      signal?.throwIfAborted();
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      signal?.throwIfAborted();
      return buffer.subarray(0, filled);
    },
    async readAll() {
      signal?.throwIfAborted();
      const bytes = await handle.readFile({ signal });
      signal?.throwIfAborted();
      return bytes;
    },
  };
}
