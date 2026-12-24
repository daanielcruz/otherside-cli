import { stat } from "node:fs/promises";
import type { BunFile } from "bun";
import { hydratePreservedImages } from "@/engine/session/compact/preserved-image-ledger.ts";
import { reconstructForeignConversation } from "@/engine/session/conversation-chain.ts";
import { agentTranscriptPathForCwd } from "@/engine/session/paths.ts";
import { recordsFromParsedLine, type SessionRecord } from "@/engine/session/record/index.ts";
import { recordsFromForeignChain } from "@/engine/session/record-lines.ts";
import { continuesSeam, transcriptSeam } from "@/engine/session/transcript/seam.ts";
import { parseLineEnvelope } from "@/engine/session/transcript/truncate.ts";

export interface SubagentTranscriptRef {
  cwd: string;
  sessionId: string;
  forkId: string;
}

const NEWLINE_BYTE = 0x0a;
const decoder = new TextDecoder();

function stripSidechain(record: SessionRecord): SessionRecord {
  if (!("isSidechain" in record) || record.isSidechain !== true) return record;
  return { ...record, isSidechain: false };
}

function nonEmptyLines(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length > 0) lines.push(line);
  }
  return lines;
}

async function readLines(path: string): Promise<string[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) return [];
  return nonEmptyLines(await file.text());
}

function recordsFromLines(lines: string[]): SessionRecord[] {
  // Foreign subagent transcripts reconstruct through the parentUuid walk, which prunes abandoned branches. Native otherside files carry `_os`, so reconstructForeignConversation returns null and they are read in file order; that order is already the active chain because forks stay linear on disk, and it preserves otherside-specific content_replacement records.
  const foreignChain = reconstructForeignConversation(lines, { sidechain: true });
  const out: SessionRecord[] = [];
  if (foreignChain !== null) {
    for (const record of recordsFromForeignChain(foreignChain)) out.push(stripSidechain(record));
  } else {
    for (const source of lines.map(parseLineEnvelope)) {
      if (!source) continue;
      for (const record of recordsFromParsedLine(source)) out.push(stripSidechain(record));
    }
  }
  hydratePreservedImages([out]);
  return out;
}

export async function loadSubagentTranscript(ref: SubagentTranscriptRef): Promise<SessionRecord[]> {
  return recordsFromLines(
    await readLines(agentTranscriptPathForCwd(ref.cwd, ref.sessionId, ref.forkId)),
  );
}

export async function subagentTranscriptSize(ref: SubagentTranscriptRef): Promise<number> {
  try {
    return (await stat(agentTranscriptPathForCwd(ref.cwd, ref.sessionId, ref.forkId))).size;
  } catch {
    return 0;
  }
}

/** One line carrying the `_os` sidecar makes the whole file native, wherever the line sits. */
function carriesNativeSidecar(line: string): boolean {
  if (!line.includes('"_os"')) return false;
  const envelope = parseLineEnvelope(line);
  return envelope !== null && "_os" in envelope;
}

/**
 * The records of lines appended to a native transcript, or null when one of them is a
 * compaction mark carrying preserved images: those resolve against every mark before
 * them, so only a read of the whole file places them right.
 */
function appendedNativeRecords(text: string): SessionRecord[] | null {
  const out: SessionRecord[] = [];
  for (const line of nonEmptyLines(text)) {
    const envelope = parseLineEnvelope(line);
    if (!envelope) continue;
    for (const record of recordsFromParsedLine(envelope)) {
      if (record.type === "compaction_mark" && record.preservedImages !== undefined) return null;
      out.push(stripSidechain(record));
    }
  }
  return out;
}

/** The length of the prefix that ends with a complete line. */
function completeLinesEnd(bytes: Uint8Array): number {
  return bytes.lastIndexOf(NEWLINE_BYTE) + 1;
}

/**
 * Follows a subagent transcript while it grows, returning on every read what
 * loadSubagentTranscript returns for the same file. A native transcript only gains
 * lines at its end, so a read parses just the lines appended since the last one and
 * keeps the records already read: its cost tracks what the agent added, not the
 * whole file. The file is read whole again while no line has proven it native (a
 * foreign transcript's active chain is rebuilt from every line), when it shrank or
 * was rewritten under the last read position, and when an appended compaction mark
 * carries preserved images. A line still being written counts on every read, as a
 * whole read counts it, and is parsed again once it ends.
 */
export class SubagentTranscriptFollower {
  private readonly path: string;
  private committed: SessionRecord[] = [];
  private consumedBytes = 0;
  private seam: Uint8Array = new Uint8Array(0);
  private appendOnly = false;

  constructor(ref: SubagentTranscriptRef) {
    this.path = agentTranscriptPathForCwd(ref.cwd, ref.sessionId, ref.forkId);
  }

  async read(): Promise<SessionRecord[]> {
    const file = Bun.file(this.path);
    if (!(await file.exists())) {
      this.forget();
      return [];
    }
    if (!this.appendOnly) return this.readWhole(file);

    const bytes = new Uint8Array(
      await file.slice(this.consumedBytes - this.seam.length).arrayBuffer(),
    );
    if (!continuesSeam(bytes, this.seam)) return this.readWhole(file);
    const appended = bytes.subarray(this.seam.length);
    const end = completeLinesEnd(appended);
    const added = appendedNativeRecords(decoder.decode(appended.subarray(0, end)));
    const pending = appendedNativeRecords(decoder.decode(appended.subarray(end)));
    if (added === null || pending === null) return this.readWhole(file);

    for (const record of added) this.committed.push(record);
    this.markConsumed(bytes.subarray(0, this.seam.length + end), this.consumedBytes + end);
    return this.committed.concat(pending);
  }

  private async readWhole(file: BunFile): Promise<SessionRecord[]> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const lines = nonEmptyLines(decoder.decode(bytes));
    const records = recordsFromLines(lines);
    const end = completeLinesEnd(bytes);
    const completeLines =
      end === bytes.length ? lines : nonEmptyLines(decoder.decode(bytes.subarray(0, end)));
    this.appendOnly = completeLines.some(carriesNativeSidecar);
    if (!this.appendOnly) {
      this.forget();
      return records;
    }
    this.committed = end === bytes.length ? records.slice() : recordsFromLines(completeLines);
    this.markConsumed(bytes.subarray(0, end), end);
    return records;
  }

  private markConsumed(throughEnd: Uint8Array, consumedBytes: number): void {
    this.consumedBytes = consumedBytes;
    this.seam = transcriptSeam(throughEnd);
  }

  private forget(): void {
    this.committed = [];
    this.consumedBytes = 0;
    this.seam = new Uint8Array(0);
    this.appendOnly = false;
  }
}
