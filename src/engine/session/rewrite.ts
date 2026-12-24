import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import {
  createPreservedImageLedger,
  preservedImagesForWire,
} from "./compact/preserved-image-ledger.ts";
import { enqueueWrite, invalidateOffsetIndex } from "./infra.ts";
import { sessionPathForCwd } from "./paths.ts";
import { type Session, SessionChain, serializeRecord } from "./record/index.ts";
import { metadataLineType, parseLineEnvelope } from "./transcript/truncate.ts";

interface SidechainLine {
  line: string;
  parentToolCallId: string | undefined;
}

interface PreservedLines {
  sidechains: SidechainLine[];
  metadataLines: string[];
}

/**
 * Rebuild the transcript file from the session's records. Refuses when those records
 * are a reduced view of a large resume: they carry bodyless stubs for turns that were
 * never materialized, so writing them back would replace real conversation with the
 * summaries that stood in for it. Callers use this as a fallback, and leaving the file
 * as it is costs at most an unpersisted edit — far less than the rewrite would.
 */
export function rewriteSession(s: Session): Promise<void> {
  const path = sessionPathForCwd(s.storageCwd, s.id);
  return enqueueWrite(path, () => rewriteSessionInQueue(s));
}

// The caller owns the transcript's write slot, including when repairing a committed cut.
export async function rewriteSessionInQueue(
  s: Session,
  recoveredMetadata: readonly string[] = [],
): Promise<void> {
  if (s.recordsArePartial) return;
  const path = sessionPathForCwd(s.storageCwd, s.id);
  mkdirSync(dirname(path), { recursive: true });
  const records = s.pendingMeta ? [s.pendingMeta, ...s.records] : [...s.records];
  const chain = new SessionChain();
  const stamp = s.stamp();
  // A full rewrite re-establishes which mark stores each image, so the pass
  // starts from an empty ledger: first occurrence in walk order stays full and
  // every later copy becomes a reference to it.
  let ledger = createPreservedImageLedger();
  const mainLines: string[] = records.map((r) => {
    const wire = preservedImagesForWire(r, ledger);
    ledger = wire.ledger;
    return serializeRecord(wire.record, chain, stamp);
  });
  const callIdToLineIndex = new Map<string, number>();
  const survivingCallIds = new Set<string>();
  records.forEach((r, index) => {
    if (r.type === "tool_call") {
      survivingCallIds.add(r.call_id);
      callIdToLineIndex.set(r.call_id, index);
    }
  });
  const preserved = await readPreservedLines(path, survivingCallIds);
  // Held records are already in `records`; only the metadata lines held beside them are not.
  const heldMetadata = (s.heldLines ?? []).map((line) => line.text.trimEnd());
  const metadata = new Map<string, string>();
  for (const line of [...heldMetadata, ...recoveredMetadata, ...preserved.metadataLines]) {
    const type = metadataLineType(line);
    if (type) metadata.set(type, line);
  }
  const payload =
    interleaveSidechains(mainLines, preserved.sidechains, callIdToLineIndex) +
    [...metadata.values()].map((line) => `${line}\n`).join("");
  atomicWriteFileSync(path, payload);
  s.heldLines = null;
  s.chain.headUuid = chain.headUuid;
  s.preservedImageLedger = ledger;
  invalidateOffsetIndex(path);
}

function isPreservedCandidateLine(line: string): boolean {
  return metadataLineType(line) !== null || line.includes('"isSidechain":true');
}

async function readPreservedLines(
  path: string,
  survivingCallIds: Set<string>,
): Promise<PreservedLines> {
  const file = Bun.file(path);
  let candidates: string[];
  try {
    if (!(await file.exists())) return { sidechains: [], metadataLines: [] };
    candidates = await streamPreservedLines(file, isPreservedCandidateLine);
  } catch {
    return { sidechains: [], metadataLines: [] };
  }
  const sidechains: SidechainLine[] = [];
  const lastByType = new Map<string, string>();
  for (const line of candidates) {
    const metadataType = metadataLineType(line);
    if (metadataType !== null) {
      lastByType.set(metadataType, line);
      continue;
    }
    const env = parseLineEnvelope(line);
    if (!env || env.isSidechain !== true) continue;
    const sidecar = env._os;
    const parentToolCallId =
      sidecar && typeof sidecar === "object"
        ? (sidecar as { parentToolCallId?: unknown }).parentToolCallId
        : undefined;
    const parent = typeof parentToolCallId === "string" ? parentToolCallId : undefined;
    if (parent !== undefined && !survivingCallIds.has(parent)) continue;
    sidechains.push({ line, parentToolCallId: parent });
  }
  return { sidechains, metadataLines: [...lastByType.values()] };
}

async function streamPreservedLines(
  file: ReturnType<typeof Bun.file>,
  keep: (line: string) => boolean,
): Promise<string[]> {
  const lines: string[] = [];
  const decoder = new TextDecoder();
  let carry = "";
  for await (const chunk of file.stream()) {
    carry += decoder.decode(chunk, { stream: true });
    let start = 0;
    let newline = carry.indexOf("\n", start);
    while (newline !== -1) {
      const line = carry.slice(start, newline);
      if (line.trim().length > 0 && keep(line)) lines.push(line);
      start = newline + 1;
      newline = carry.indexOf("\n", start);
    }
    if (start > 0) carry = carry.slice(start);
  }
  carry += decoder.decode();
  if (carry.trim().length > 0 && keep(carry)) lines.push(carry);
  return lines;
}

function interleaveSidechains(
  mainLines: string[],
  sidechains: SidechainLine[],
  callIdToLineIndex: Map<string, number>,
): string {
  if (sidechains.length === 0) return mainLines.map((l) => `${l}\n`).join("");
  const afterLine = new Map<number, string[]>();
  const trailing: string[] = [];
  for (const sidechain of sidechains) {
    const parentIndex =
      sidechain.parentToolCallId !== undefined
        ? callIdToLineIndex.get(sidechain.parentToolCallId)
        : undefined;
    if (parentIndex === undefined) {
      trailing.push(sidechain.line);
      continue;
    }
    const bucket = afterLine.get(parentIndex) ?? [];
    bucket.push(sidechain.line);
    afterLine.set(parentIndex, bucket);
  }
  const parts: string[] = [];
  mainLines.forEach((line, index) => {
    parts.push(line);
    const attached = afterLine.get(index);
    if (attached) for (const sc of attached) parts.push(sc);
  });
  for (const sc of trailing) parts.push(sc);
  return parts.map((l) => `${l}\n`).join("");
}
