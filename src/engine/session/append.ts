import { mkdirSync } from "node:fs";
import { appendFile, stat, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { errnoCode, errorMessage, isErrno } from "@/kernel/std/errno.ts";
import { preservedImagesForWire } from "./compact/preserved-image-ledger.ts";
import { spillCompactionSummaryForMemory } from "./compact/summary-spill.ts";
import { enqueueWrite, offsetIndexForAppend, rawChainFor, recordAppendedLine } from "./infra.ts";
import { agentTranscriptPathForCwd, sessionPathForCwd } from "./paths.ts";
import {
  type HookEventRecord,
  isMessageRecord,
  type Session,
  SessionChain,
  type SessionRecord,
  type SessionStamp,
  serializeRecord,
  type UsageRecord,
} from "./record/index.ts";
import type { TranscriptLine } from "./record/state.ts";
import { appendSystemInjection } from "./system-injection-store.ts";
import { SessionWriteError } from "./write-failure.ts";

export async function appendRecordRaw(
  cwd: string,
  sessionId: string,
  r: SessionRecord,
): Promise<void> {
  const path = sessionPathForCwd(cwd, sessionId);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const stamp: SessionStamp = { sessionId, cwd };
  const line = `${serializeRecord(r, rawChainFor(sessionId), stamp)}\n`;
  await enqueueWrite(path, async () => {
    const index = await offsetIndexForAppend(path);
    await appendFile(path, line, "utf8");
    recordAppendedLine(index, null, Buffer.byteLength(line, "utf8"));
  });
}

export async function appendAgentRecordRaw(
  ref: { cwd: string; sessionId: string; agentId: string },
  r: SessionRecord,
): Promise<void> {
  const path = agentTranscriptPathForCwd(ref.cwd, ref.sessionId, ref.agentId);
  mkdirSync(dirname(path), { recursive: true });
  const stamp: SessionStamp = { sessionId: ref.sessionId, cwd: ref.cwd };
  const line = `${serializeRecord(r, rawChainFor(`${ref.sessionId}/${ref.agentId}`), stamp)}\n`;
  await enqueueWrite(path, () => appendFile(path, line, "utf8"));
}

export async function appendRawLine(path: string, line: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await enqueueWrite(path, async () => {
    const index = await offsetIndexForAppend(path);
    await appendFile(path, `${line}\n`, "utf8");
    recordAppendedLine(index, null, Buffer.byteLength(`${line}\n`, "utf8"));
  });
}

export async function appendHookEventRecord(s: Session, r: HookEventRecord): Promise<void> {
  // Hook events are capped live diagnostics. Durable goal lifecycle state uses
  // goal_status attachment records in the session transcript.
  s.pushHookEvent(r);
}

export async function appendUsageRecord(s: Session, r: UsageRecord): Promise<void> {
  // Usage records persist to the transcript jsonl (they are the only ledger source
  // for fork/estimated spend — see src/engine/session/usage/store.ts sidechain comment)
  // but are held in memory in the capped `usageRecords` store, never `records[]`.
  s.pushUsageRecord(r);
  const stamp = s.stamp();
  const lines = drainPendingMetaLine(s, stamp);
  lines.push({ text: `${serializeRecord(r, s.chain, stamp)}\n`, uuid: null });
  await writeSessionLines(s, lines);
}

export async function appendRecord(
  s: Session,
  r: SessionRecord,
  acceptance?: { accept: () => boolean },
): Promise<void> {
  try {
    await appendRecords(s, [r], acceptance);
  } catch (error) {
    if (
      acceptance ||
      (r.type !== "assistant_message" && r.type !== "api_error") ||
      (!(error instanceof SessionWriteError) && errnoCode(error) === null)
    )
      throw error;
    const path = sessionPathForCwd(s.storageCwd, s.id);
    s.append("transcript_write_failed", { path, error: errorMessage(error) });
    s.transcriptWriterHealth.recordFailure(path, error);
    // Keep record-based edits and live sync consistent with the reply in model context,
    // without advancing the durable chain or claiming a file offset for the lost write.
    s.pushRecord(r);
  }
}

export async function appendRecords(
  s: Session,
  records: readonly SessionRecord[],
  acceptance?: { accept: () => boolean },
): Promise<void> {
  if (records.length === 0) return;
  const hasSystemInjection = records.some(
    (record) => record.type === "injection_queued" && record.source !== "user",
  );
  if (hasSystemInjection) {
    const record = records[0];
    if (records.length !== 1 || record?.type !== "injection_queued") {
      throw new Error("System injections must be appended individually");
    }
    await appendSystemInjection(s, record);
    return;
  }
  const pending = await Promise.all(records.map(prepareRecordWrite));
  await persistRecordsAndCommit(s, pending, acceptance);
}

async function prepareRecordWrite(record: SessionRecord): Promise<PendingRecordWrite> {
  const generatedUuid =
    isUuidRecord(record) && typeof record.uuid !== "string" ? crypto.randomUUID() : null;
  const recordForPersistence = withGeneratedUuid(record, generatedUuid);
  const recordForMemory =
    recordForPersistence.type === "compaction_mark"
      ? {
          ...recordForPersistence,
          summary_ref: await spillCompactionSummaryForMemory(recordForPersistence.summary_ref),
        }
      : recordForPersistence;
  return { record, recordForPersistence, recordForMemory, generatedUuid };
}

interface PendingRecordWrite {
  record: SessionRecord;
  recordForPersistence: SessionRecord;
  recordForMemory: SessionRecord;
  generatedUuid: string | null;
}

async function persistRecordsAndCommit(
  s: Session,
  pending: readonly PendingRecordWrite[],
  acceptance?: { accept: () => boolean },
): Promise<void> {
  const path = sessionPathForCwd(s.storageCwd, s.id);
  await enqueueWrite(path, async () => {
    const pendingMeta = pending[0]?.record.type === "session_meta" ? null : s.pendingMeta;
    const pendingChain = new SessionChain();
    pendingChain.headUuid = s.chain.headUuid;
    const stamp = s.stamp();
    const lines: TranscriptLine[] = [];

    if (pendingMeta !== null) {
      lines.push({ text: `${serializeRecord(pendingMeta, pendingChain, stamp)}\n`, uuid: null });
    }
    // Both the chain and image ledger stay private until the entire payload is
    // durable and accepted. Later records can reference earlier images in this batch.
    let pendingLedger = s.preservedImageLedger;
    for (const item of pending) {
      const record = item.recordForPersistence;
      const uuid = isUuidRecord(record) && typeof record.uuid === "string" ? record.uuid : null;
      const wire = preservedImagesForWire(record, pendingLedger);
      pendingLedger = wire.ledger;
      lines.push({ text: `${serializeRecord(wire.record, pendingChain, stamp)}\n`, uuid });
    }

    const held = s.heldLines;
    if (held !== null && !pending.some((item) => isMessageRecord(item.record))) {
      if (acceptance && !acceptance.accept()) return;
      held.push(...lines);
    } else {
      const accepted = await appendLinesAccepted(s, path, [...(held ?? []), ...lines], acceptance);
      if (!accepted) return;
      s.heldLines = null;
    }
    if (pendingMeta !== null) s.pushRecord(pendingMeta);
    s.pendingMeta = null;
    for (const item of pending) {
      if (item.generatedUuid !== null && isUuidRecord(item.record)) {
        item.record.uuid = item.generatedUuid;
      }
      s.pushRecord(
        item.recordForMemory.type === "compaction_mark" ? item.recordForMemory : item.record,
      );
    }
    s.chain.headUuid = pendingChain.headUuid;
    s.preservedImageLedger = pendingLedger;
  });
}

/**
 * Appends `lines` to the transcript inside its write slot; false when the caller
 * refused them once written, which cuts them back out. A failed write is rolled back.
 */
async function appendLinesAccepted(
  s: Session,
  path: string,
  lines: readonly TranscriptLine[],
  acceptance?: { accept: () => boolean },
): Promise<boolean> {
  mkdirSync(dirname(path), { recursive: true });
  const payload = lines.map((line) => line.text).join("");
  const index = await offsetIndexForAppend(path);
  const originalSize = await stat(path).then(
    (info) => info.size,
    (error: unknown) => {
      if (isErrno(error, "ENOENT")) return 0;
      throw error;
    },
  );
  try {
    await appendFile(path, payload, "utf8");
  } catch (error) {
    // appendFile may fail after a partial write. Keep the writer lock through
    // rollback so later appends cannot retain a partial batch.
    const rollbackError = await rollBackAppend(path, originalSize);
    throw new SessionWriteError({ path, cause: error, rollbackError });
  }
  s.transcriptWriterHealth.markRecovered(path);
  if (acceptance && !acceptance.accept()) {
    await truncate(path, originalSize);
    return false;
  }
  for (const line of lines) {
    recordAppendedLine(index, line.uuid, Buffer.byteLength(line.text, "utf8"));
  }
  return true;
}

/** Cuts a failed append back to the size the file had; returns the rollback's own failure, if any. */
async function rollBackAppend(path: string, originalSize: number): Promise<unknown> {
  try {
    await truncate(path, originalSize);
    return undefined;
  } catch (rollbackError) {
    if (originalSize === 0 && isErrno(rollbackError, "ENOENT")) return undefined;
    return rollbackError;
  }
}

type UuidRecord = Extract<
  SessionRecord,
  {
    type:
      | "user_message"
      | "assistant_message"
      | "api_error"
      | "tool_call"
      | "tool_result"
      | "attachment"
      | "compaction_mark";
  }
>;

function withGeneratedUuid(record: SessionRecord, uuid: string | null): SessionRecord {
  if (uuid === null || !isUuidRecord(record)) return record;
  return { ...record, uuid };
}

function isUuidRecord(record: SessionRecord): record is UuidRecord {
  return (
    record.type === "user_message" ||
    record.type === "assistant_message" ||
    record.type === "api_error" ||
    record.type === "tool_call" ||
    record.type === "tool_result" ||
    record.type === "attachment" ||
    record.type === "compaction_mark"
  );
}

/** Appends one line that is not a record, such as a metadata line, behind the session's queued writes. */
export function appendSessionLine(s: Session, line: string): Promise<void> {
  return writeSessionLines(s, [{ text: `${line}\n`, uuid: null }]);
}

/** Holds the new session's lines in memory until its first conversation turn is written. */
export function holdTranscriptUntilFirstTurn(s: Session): void {
  s.heldLines = [];
}

async function writeSessionLines(s: Session, lines: TranscriptLine[]): Promise<void> {
  const payload = lines.map((l) => l.text).join("");
  const path = sessionPathForCwd(s.storageCwd, s.id);
  await enqueueWrite(path, async () => {
    if (s.heldLines !== null) {
      s.heldLines.push(...lines);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const index = await offsetIndexForAppend(path);
    await appendFile(path, payload, "utf8").catch((error: unknown) => {
      throw new SessionWriteError({ path, cause: error });
    });
    s.transcriptWriterHealth.markRecovered(path);
    for (const line of lines) {
      recordAppendedLine(index, line.uuid, Buffer.byteLength(line.text, "utf8"));
    }
  });
}

function drainPendingMetaLine(s: Session, stamp: SessionStamp): TranscriptLine[] {
  if (s.pendingMeta !== null) {
    const meta = s.pendingMeta;
    s.pushRecord(meta);
    s.pendingMeta = null;
    return [{ text: `${serializeRecord(meta, s.chain, stamp)}\n`, uuid: null }];
  }
  return [];
}
