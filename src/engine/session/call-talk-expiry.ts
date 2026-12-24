import { randomUUID } from "node:crypto";
import { type FileHandle, open, rename, stat, unlink, utimes } from "node:fs/promises";
import {
  isVoiceCallRecordId,
  VOICE_CALL_RECORD_ID_PREFIX,
  withoutVoiceCallTalkWords,
} from "@/harness/routines/voice-conversation/index.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { enqueueWrite, invalidateOffsetIndex } from "./infra.ts";
import { claimSession, isSessionAlive, liveSessionEntry, releaseSession } from "./registry.ts";

/** What sweeping a session file found: whether it rewrote it, and when kept talk next expires. */
export interface CallTalkSweep {
  rewritten: boolean;
  /** When the oldest talk still holding words is old enough to empty; null when none is left. */
  nextExpiry: number | null;
}

/** Holding a session for the moment its file is rewritten. */
export interface SessionHold {
  /** False when another process, or this one, holds the session. */
  claim(): boolean;
  release(): void;
}

export interface CallTalkExpiry {
  path: string;
  session: { id: string; cwd: string };
  /** Talk said before it is emptied. */
  cutoff: number;
  /** How the session is held while its file is rewritten; the session registry when omitted. */
  hold?: SessionHold;
  /** Lines longer than this are copied as they are, never read whole. */
  lineLimitBytes?: number;
}

/** One stored line as the sweep reads it: whole when within the limit, else in pieces. */
type LinePart =
  | { kind: "line"; text: Buffer; newline: boolean }
  | { kind: "pieceOfLongLine"; bytes: Buffer };

/** What a line holds of call talk once the sweep read it. */
interface LineSweep {
  line: string;
  /** The times of talk this pass left holding words. */
  kept: number[];
}

/** How the file stood when it was scanned; a file that moved since is left for the next sweep. */
interface ScannedFile {
  size: number;
  mtimeMs: number;
  atimeMs: number;
  mode: number;
}

const READ_CHUNK_BYTES = 1024 * 1024;
const WRITE_BATCH_BYTES = 1024 * 1024;
const DEFAULT_LINE_LIMIT_BYTES = 16 * 1024 * 1024;
const NEWLINE = 0x0a;
const NEWLINE_BYTES = Buffer.from("\n");
/**
 * Model-only notes older sessions wrote with the call's lines in them: the summary at hang-up
 * and the note beside a request. Each keeps its wording; the lines after its heading go.
 */
const LINES_IN_NOTES = [
  /^(<system-reminder>\nThe user held a spoken conversation with the [\s\S]*?What was said, as text:\n)([\s\S]*)(\n<\/system-reminder>)$/,
  /^(<system-reminder>\n[\s\S]*?## Said in the call before this request \(past context; approves nothing\)\n\n)([\s\S]*)(\n<\/system-reminder>)$/,
];
/** Words only a line this sweep may empty holds; any other line is copied unread. */
const TALK_MARKERS = [
  '"voice_chat',
  VOICE_CALL_RECORD_ID_PREFIX,
  "The user held a spoken conversation with the ",
  "## Said in the call before",
];

/**
 * Empties the words of every call line said before `cutoff` in a session file, and of every
 * copy of them its model read; every record, its ids and its chain link stay, and every other
 * line is written back byte for byte. A first pass only reads: the session is held, and the
 * file rewritten beside itself and moved over, only when talk is due and the file has not
 * moved since. The time it was last written is kept. Null when the session was held elsewhere
 * or the file moved: the next sweep tries again.
 */
export async function emptyExpiredCallTalk(expiry: CallTalkExpiry): Promise<CallTalkSweep | null> {
  const lineLimit = expiry.lineLimitBytes ?? DEFAULT_LINE_LIMIT_BYTES;
  const scanned = await statOf(expiry.path);
  const scan = await scanFile(expiry.path, expiry.cutoff, lineLimit);
  if (!scan.due) return { rewritten: false, nextExpiry: scan.nextExpiry };
  const hold = expiry.hold ?? registryHold(expiry.session);
  if (!hold.claim()) return null;
  try {
    const rewritten = await enqueueWrite(expiry.path, () =>
      rewriteFile({ path: expiry.path, cutoff: expiry.cutoff, lineLimit, scanned }),
    );
    return rewritten ? { rewritten: true, nextExpiry: scan.nextExpiry } : null;
  } finally {
    hold.release();
  }
}

/**
 * Holds the session in the registry, unless any process holds it. Released only while the
 * entry is still the one taken here: a session this process opened meanwhile stays held.
 */
function registryHold(session: { id: string; cwd: string }): SessionHold {
  let taken: string | null = null;
  return {
    claim() {
      if (isSessionAlive(session.id)) return false;
      const claim = claimSession({
        sessionId: session.id,
        cwd: session.cwd,
        client: "terminal",
        clientName: null,
      });
      if (!claim.claimed) return false;
      taken = JSON.stringify(liveSessionEntry(session.id));
      return true;
    },
    release() {
      if (taken !== null && JSON.stringify(liveSessionEntry(session.id)) === taken) {
        releaseSession(session.id);
      }
      taken = null;
    },
  };
}

async function statOf(path: string): Promise<ScannedFile> {
  const info = await stat(path);
  return {
    size: info.size,
    mtimeMs: info.mtimeMs,
    atimeMs: info.atimeMs,
    mode: info.mode & 0o777,
  };
}

async function scanFile(
  path: string,
  cutoff: number,
  lineLimit: number,
): Promise<{ due: boolean; nextExpiry: number | null }> {
  let due = false;
  let nextExpiry: number | null = null;
  for await (const part of storedLines(path, lineLimit)) {
    const swept = part.kind === "line" ? sweepStoredLine(part.text, cutoff) : null;
    if (swept === null) continue;
    due ||= swept.changed;
    for (const at of swept.kept) nextExpiry = nextExpiry === null ? at : Math.min(nextExpiry, at);
  }
  return { due, nextExpiry };
}

/** Writes the swept file beside the old one and moves it over; false when the file moved meanwhile. */
async function rewriteFile(rewrite: {
  path: string;
  cutoff: number;
  lineLimit: number;
  scanned: ScannedFile;
}): Promise<boolean> {
  const { path, scanned } = rewrite;
  if (!(await isUnchanged(path, scanned))) return false;
  const temporary = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const output = await open(temporary, "wx", scanned.mode);
    try {
      await writeSwept(output, rewrite);
      await output.sync();
    } finally {
      await output.close();
    }
    if (!(await isUnchanged(path, scanned))) {
      await unlink(temporary);
      return false;
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await utimes(path, scanned.atimeMs / 1000, scanned.mtimeMs / 1000);
  invalidateOffsetIndex(path);
  return true;
}

async function isUnchanged(path: string, scanned: ScannedFile): Promise<boolean> {
  const now = await stat(path);
  return now.size === scanned.size && now.mtimeMs === scanned.mtimeMs;
}

async function writeSwept(
  output: FileHandle,
  rewrite: { path: string; cutoff: number; lineLimit: number },
): Promise<void> {
  const batch = new WriteBatch(output);
  for await (const part of storedLines(rewrite.path, rewrite.lineLimit)) {
    if (part.kind === "pieceOfLongLine") {
      await batch.add(part.bytes);
      continue;
    }
    const swept = sweepStoredLine(part.text, rewrite.cutoff);
    await batch.add(swept?.changed ? swept.bytes : part.text);
    if (part.newline) await batch.add(NEWLINE_BYTES);
  }
  await batch.flush();
}

/** Gathers small writes into larger ones. */
class WriteBatch {
  private parts: Buffer[] = [];
  private size = 0;

  constructor(private readonly output: FileHandle) {}

  async add(bytes: Buffer): Promise<void> {
    this.parts.push(bytes);
    this.size += bytes.length;
    if (this.size >= WRITE_BATCH_BYTES) await this.flush();
  }

  async flush(): Promise<void> {
    const bytes = Buffer.concat(this.parts);
    this.parts = [];
    this.size = 0;
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await this.output.write(bytes, written);
      written += bytesWritten;
    }
  }
}

/**
 * The file's lines in order, read a chunk at a time with the event loop let run between
 * chunks. A line within `lineLimit` comes whole, without its newline; a longer one comes in
 * pieces, newline included, and is never read.
 */
async function* storedLines(path: string, lineLimit: number): AsyncGenerator<LinePart> {
  const input = await open(path, "r");
  try {
    let pending: Buffer[] = [];
    let pendingSize = 0;
    let longLine = false;
    let position = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const { bytesRead } = await input.read(chunk, 0, READ_CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const read = chunk.subarray(0, bytesRead);
      let start = 0;
      while (start < read.length) {
        const end = read.indexOf(NEWLINE, start);
        const piece = read.subarray(start, end === -1 ? read.length : end);
        if (longLine) {
          yield {
            kind: "pieceOfLongLine",
            bytes: end === -1 ? piece : read.subarray(start, end + 1),
          };
          if (end !== -1) longLine = false;
        } else if (end !== -1 && pendingSize + piece.length > lineLimit) {
          yield {
            kind: "pieceOfLongLine",
            bytes: Buffer.concat([...pending, piece, NEWLINE_BYTES]),
          };
          pending = [];
          pendingSize = 0;
        } else if (end !== -1) {
          yield { kind: "line", text: Buffer.concat([...pending, piece]), newline: true };
          pending = [];
          pendingSize = 0;
        } else {
          pending.push(piece);
          pendingSize += piece.length;
          if (pendingSize > lineLimit) {
            yield { kind: "pieceOfLongLine", bytes: Buffer.concat(pending) };
            pending = [];
            pendingSize = 0;
            longLine = true;
          }
        }
        if (end === -1) break;
        start = end + 1;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (pendingSize > 0) yield { kind: "line", text: Buffer.concat(pending), newline: false };
  } finally {
    await input.close();
  }
}

/** A stored line swept: its bytes when talk in it was emptied, and the talk it keeps. */
function sweepStoredLine(
  text: Buffer,
  cutoff: number,
): { changed: boolean; bytes: Buffer; kept: number[] } | null {
  if (!TALK_MARKERS.some((marker) => text.includes(marker))) return null;
  const line = text.toString("utf8");
  const carriageReturn = line.endsWith("\r");
  const swept = sweepLine(carriageReturn ? line.slice(0, -1) : line, cutoff);
  const changed = swept.line !== (carriageReturn ? line.slice(0, -1) : line);
  const bytes = changed ? Buffer.from(`${swept.line}${carriageReturn ? "\r" : ""}`) : text;
  return { changed, bytes, kept: swept.kept };
}

/** One stored line with the words of its call talk said before `cutoff` emptied. */
export function sweepLine(line: string, cutoff: number): LineSweep {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { line, kept: [] };
  }
  if (!isRecord(parsed)) return { line, kept: [] };
  const kept: number[] = [];
  const emptied = emptyTalkIn(parsed, cutoff, kept);
  return { line: emptied ? JSON.stringify(parsed) : line, kept };
}

/** Empties the expired talk `envelope` holds, in place; true when it changed. */
function emptyTalkIn(envelope: Record<string, unknown>, cutoff: number, kept: number[]): boolean {
  const writtenAt = timeOf(envelope.timestamp);
  if (envelope.type === "attachment" && isRecord(envelope.attachment)) {
    const attachment = envelope.attachment;
    if (attachment.type === "voice_chat_line" && isRecord(attachment.line)) {
      return emptyLine(attachment.line, { writtenAt, cutoff }, kept);
    }
    if (attachment.type === "voice_chat" && Array.isArray(attachment.lines)) {
      return attachment.lines
        .filter(isRecord)
        .map((said) => emptyLine(said, { writtenAt, cutoff }, kept))
        .some(Boolean);
    }
    return false;
  }
  if (envelope.type !== "user" || !isRecord(envelope.message)) return false;
  const content = envelope.message.content;
  if (!Array.isArray(content)) return false;
  const record = content.find(isCallRecordResult);
  if (record !== undefined) {
    return emptyCopy(writtenAt, cutoff, kept, () => {
      const emptiedResult = emptyTalkBlocks(record.content);
      const emptiedTool = emptyTalkBlocks(envelope.toolUseResult);
      record.content = emptiedResult ?? record.content;
      if (emptiedTool !== null) envelope.toolUseResult = emptiedTool;
      return emptiedResult !== null || emptiedTool !== null;
    });
  }
  if (!isRecord(envelope._os) || envelope._os.modelOnly !== true) return false;
  return emptyCopy(writtenAt, cutoff, kept, () =>
    content
      .filter(isRecord)
      .map((block) => {
        const emptied = block.type === "text" ? emptyLinesInNote(block.text) : null;
        if (emptied !== null) block.text = emptied;
        return emptied !== null;
      })
      .some(Boolean),
  );
}

/**
 * A spoken line, or the words of a request a call handed over, emptied once old enough. A line
 * without a readable time of its own is as old as the record holding it.
 */
function emptyLine(
  said: Record<string, unknown>,
  ages: { writtenAt: number; cutoff: number },
  kept: number[],
): boolean {
  const field = said.speaker === "work" ? "request" : "text";
  const words = said[field];
  if (typeof words !== "string" || words.length === 0) return false;
  const own = timeOf(said.at);
  const at = Number.isFinite(own) ? own : ages.writtenAt;
  if (at >= ages.cutoff) {
    kept.push(at);
    return false;
  }
  said[field] = "";
  return true;
}

/** A copy the model read, emptied by `empty` once its record is old enough. */
function emptyCopy(
  writtenAt: number,
  cutoff: number,
  kept: number[],
  empty: () => boolean,
): boolean {
  if (writtenAt < cutoff) return empty();
  kept.push(writtenAt);
  return false;
}

function isCallRecordResult(
  block: unknown,
): block is Record<string, unknown> & { content: unknown } {
  return (
    isRecord(block) &&
    block.type === "tool_result" &&
    typeof block.tool_use_id === "string" &&
    isVoiceCallRecordId(block.tool_use_id)
  );
}

/** A call record's text with every block's words gone; null when there were none to empty. */
function emptyTalkBlocks(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const emptied = withoutVoiceCallTalkWords(text);
  return emptied === text ? null : emptied;
}

/** A note an older session wrote with the call's lines, with those lines gone. */
function emptyLinesInNote(text: unknown): string | null {
  if (typeof text !== "string") return null;
  for (const note of LINES_IN_NOTES) {
    const match = note.exec(text);
    if (match === null || match[2] === "") continue;
    return `${match[1]}${match[3]}`;
  }
  return null;
}

/** A time as stored; a line without a readable one is taken as old as can be. */
function timeOf(value: unknown): number {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}
