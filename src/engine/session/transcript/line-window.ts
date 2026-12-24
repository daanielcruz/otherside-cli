import type { FileHandle } from "node:fs/promises";

const WINDOW_READ_BYTES = 1_048_576;
const NEWLINE_BYTE = 0x0a;

/** Receives one complete line (without its newline) and its start offset; false stops the read after it. */
export type LineVisitor = (line: Buffer, offset: number) => boolean;

/**
 * Reads the complete lines that start at `from` and end by `until`, in file order.
 * A line still being written past `until` is left for a later read. Returns the
 * position after the last line read, so a caller continues exactly there.
 */
export async function readLinesForward(
  handle: FileHandle,
  window: { from: number; until: number },
  visit: LineVisitor,
): Promise<number> {
  const buffer = Buffer.allocUnsafe(WINDOW_READ_BYTES);
  let position = window.from;
  let consumed = window.from;
  let pending: Buffer[] = [];
  while (position < window.until) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, window.until - position),
      position,
    );
    if (bytesRead === 0) break;
    let cursor = 0;
    while (cursor < bytesRead) {
      const newline = buffer.indexOf(NEWLINE_BYTE, cursor);
      if (newline === -1 || newline >= bytesRead) {
        pending.push(Buffer.from(buffer.subarray(cursor, bytesRead)));
        break;
      }
      const tail = buffer.subarray(cursor, newline);
      const line = pending.length === 0 ? tail : Buffer.concat([...pending, tail]);
      const offset = consumed;
      pending = [];
      cursor = newline + 1;
      consumed = position + cursor;
      if (!visit(line, offset)) return consumed;
    }
    position += bytesRead;
  }
  return consumed;
}

/**
 * Walks the complete lines that end by `before` from the last one backwards. Returns
 * the start of the earliest line visited, or `before` when there is none.
 */
export async function readLinesBackward(
  handle: FileHandle,
  before: number,
  visit: LineVisitor,
): Promise<number> {
  let cursor = before;
  let carry: Buffer = Buffer.alloc(0);
  let lineEnd = before;
  while (lineEnd > 0) {
    const ownNewline = lineEnd - 1 - cursor;
    const previous = ownNewline > 0 ? carry.lastIndexOf(NEWLINE_BYTE, ownNewline - 1) : -1;
    if (previous === -1 && cursor > 0) {
      const start = Math.max(0, cursor - WINDOW_READ_BYTES);
      const chunk = Buffer.allocUnsafe(cursor - start);
      await readExactly(handle, chunk, start);
      carry = Buffer.concat([chunk, carry.subarray(0, lineEnd - cursor)]);
      cursor = start;
      continue;
    }
    const lineStart = cursor + previous + 1;
    const line = carry.subarray(lineStart - cursor, lineEnd - 1 - cursor);
    lineEnd = lineStart;
    if (!visit(line, lineStart)) break;
  }
  return lineEnd;
}

/** The end of the last complete line at or before `position`. */
export async function lineBoundaryAtOrBefore(
  handle: FileHandle,
  position: number,
): Promise<number> {
  const probe = Buffer.allocUnsafe(WINDOW_READ_BYTES);
  let end = position;
  while (end > 0) {
    const start = Math.max(0, end - probe.length);
    const length = end - start;
    await readExactly(handle, probe.subarray(0, length), start);
    const newline = probe.subarray(0, length).lastIndexOf(NEWLINE_BYTE);
    if (newline !== -1) return start + newline + 1;
    end = start;
  }
  return 0;
}

export async function readExactly(
  handle: FileHandle,
  target: Buffer,
  position: number,
): Promise<number> {
  let filled = 0;
  while (filled < target.length) {
    const { bytesRead } = await handle.read(
      target,
      filled,
      target.length - filled,
      position + filled,
    );
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled;
}
