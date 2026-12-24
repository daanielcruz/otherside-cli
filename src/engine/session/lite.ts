import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";

// Bounded head/tail window for cheap per-session metadata extraction
// (titles, preview, cwd) without scanning the whole transcript. 64KB rides
// out large early records (image pastes routinely exceed 16KB as one line)
// that would otherwise push the title line beyond the head window.
export const LITE_READ_BYTES = 64 * 1024;

export interface SessionLite {
  head: string;
  tail: string;
}

export interface SessionLiteRequest {
  path: string;
  sizeBytes: number;
  buffer: Buffer;
}

export async function readSessionLite(request: SessionLiteRequest): Promise<SessionLite | null> {
  try {
    const handle = await open(request.path, "r");
    try {
      const headLength = Math.min(LITE_READ_BYTES, request.buffer.length);
      const headRead = await handle.read(request.buffer, 0, headLength, 0);
      const head = request.buffer.toString("utf8", 0, headRead.bytesRead);
      const tailOffset = Math.max(0, request.sizeBytes - LITE_READ_BYTES);
      if (tailOffset === 0) return { head, tail: head };
      const tailRead = await handle.read(request.buffer, 0, headLength, tailOffset);
      return { head, tail: request.buffer.toString("utf8", 0, tailRead.bytesRead) };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/** The same window read without yielding, for an exit that cannot wait. */
export function readSessionLiteSync(path: string): SessionLite | null {
  try {
    const file = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(LITE_READ_BYTES);
      const windowAt = (offset: number): string =>
        buffer.toString("utf8", 0, readSync(file, buffer, 0, LITE_READ_BYTES, offset));
      const head = windowAt(0);
      const tailOffset = Math.max(0, fstatSync(file).size - LITE_READ_BYTES);
      return { head, tail: tailOffset === 0 ? head : windowAt(tailOffset) };
    } finally {
      closeSync(file);
    }
  } catch {
    return null;
  }
}
