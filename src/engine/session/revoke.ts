import { type FileHandle, open } from "node:fs/promises";
import { isAvailabilityNoticeAttachment } from "@/engine/session/availability/delivery.ts";
import {
  isConversationOpeningAttachment,
  isOpeningNoticeAttachment,
  restoreSessionOpening,
} from "@/engine/session/opening/index.ts";
import { errorMessage, isErrno } from "@/kernel/std/errno.ts";
import {
  anchorFromIndex,
  enqueueWrite,
  invalidateOffsetIndex,
  KEPT_TAIL_MAX_BYTES,
  offsetIndexCutAt,
  recordAppendedLine,
  type SessionOffsetIndex,
} from "./infra.ts";
import { sessionPathForCwd } from "./paths.ts";
import {
  isTranscriptLinked,
  type Session,
  SessionChain,
  type SessionRecord,
  type SessionStamp,
  serializeRecord,
  type UserMessageRecord,
} from "./record/index.ts";
import { rewriteSession } from "./rewrite.ts";
import {
  findAnchorLine,
  type LinePatch,
  parseLineEnvelope,
  patchSegment,
  readRange,
  spliceTailStreaming,
} from "./transcript/truncate.ts";

/** Each revoked record's uuid, mapped to the line that takes its place (null: none). */
type Revocation = ReadonlyMap<string, SessionRecord | null>;

// A submission can have multiple durable user records but one model input.
// Explicit identity is the boundary; adjacency and text equality are not.
export function revokeLastUnansweredUserMessage(
  s: Session,
  submissionId?: string,
  options?: { tailOnly: boolean },
): boolean {
  const record = lastUnansweredUserRecord(s);
  const identity = submissionId ?? record?.submissionId;
  if (identity) return revokeSubmission(s, identity, options?.tailOnly === true);
  if (!record) return false;
  const lastMessage = s.messages.at(-1);
  if (
    lastMessage?.role === "user" &&
    lastMessage.content.length === 1 &&
    lastMessage.content[0]?.type === "text" &&
    lastMessage.content[0].text === record.content
  )
    s.messages.pop();
  revokeRecords(s, [record]);
  return true;
}

export function unansweredUserSubmissionId(s: Session): string | null {
  return lastUnansweredUserRecord(s)?.submissionId ?? null;
}

function lastUnansweredUserRecord(s: Session): UserMessageRecord | null {
  for (let index = s.records.length - 1; index >= 0; index--) {
    const record = s.records[index];
    if (!record) continue;
    if (record.type === "session_meta" || record.type === "usage" || record.type === "hook_event")
      continue;
    // A notice of what the model can load follows the prompt it was delivered
    // with; it answers nothing.
    if (
      record.type === "attachment" &&
      (isAvailabilityNoticeAttachment(record.attachment) ||
        isConversationOpeningAttachment(record.attachment) ||
        isOpeningNoticeAttachment(record.attachment))
    )
      continue;
    if (record.type === "assistant_message" && record.content === "" && !record.thinking) continue;
    return record.type === "user_message" ? record : null;
  }
  return null;
}

function revokeSubmission(s: Session, submissionId: string, tailOnly = false): boolean {
  const records = s.records.filter(
    (record): record is UserMessageRecord =>
      record.type === "user_message" && record.submissionId === submissionId,
  );
  if (records.length === 0 || (tailOnly && records.some((record) => !record.uuid))) return false;
  const trailing = tailOnly ? s.records.slice(s.records.indexOf(records[0]!)) : [];
  if (
    trailing.some(
      (record) =>
        (record.type === "assistant_message" && record.content.trim().length > 0) ||
        record.type === "tool_call" ||
        record.type === "tool_result" ||
        (record.type === "user_message" && record.submissionId !== submissionId && !record.isMeta),
    )
  )
    return false;
  const tail = trailing.filter(
    (record) =>
      record.type === "assistant_message" ||
      record.type === "api_error" ||
      record.type === "attachment" ||
      (record.type === "user_message" && record.isMeta === true),
  );
  for (let index = s.messages.length - 1; index >= 0; index--) {
    if (s.messages[index]?.id === submissionId)
      s.messages.splice(index, tailOnly ? s.messages.length - index : 1);
  }
  if (s.pendingUserSubmissionId === submissionId) s.pendingUserSubmissionId = null;
  revokeRecords(s, [...records, ...tail], tailOnly);
  return true;
}

// A revoked queued input keeps its delivery receipt, otherwise its injection_queued
// record would become pending again on resume.
function revocationReceipt(record: UserMessageRecord): SessionRecord | null {
  if (!record.queueId) return null;
  return {
    type: "injection_dequeued",
    ts: record.ts,
    text: record.content,
    queueId: record.queueId,
  };
}

function revokeRecords(s: Session, records: readonly SessionRecord[], tailOnly = false): void {
  const revoked = new Set<SessionRecord>(records);
  const revocation = new Map<string, SessionRecord | null>();
  let revokedOpening = false;
  for (let index = s.records.length - 1; index >= 0; index--) {
    const record = s.records[index];
    if (!record || !revoked.has(record)) continue;
    if (record.type === "attachment" && isConversationOpeningAttachment(record.attachment)) {
      revokedOpening = true;
    }
    const receipt = record.type === "user_message" ? revocationReceipt(record) : null;
    s.records.splice(index, 1, ...(receipt ? [receipt] : []));
    if ("uuid" in record && record.uuid) revocation.set(record.uuid, receipt);
  }
  if (revokedOpening) restoreSessionOpening(s.id, s.records);
  // A partial history may omit the parent; the tail splice resolves it from disk.
  if (!tailOnly && s.chain.headUuid !== null && revocation.has(s.chain.headUuid)) {
    restoreChainHeadFromRecords(s);
  }
  // A record without a uuid cannot be found in the transcript, so only a rewrite
  // from the records can drop it.
  persistRevocation(
    s,
    tailOnly || revocation.size === records.length ? revocation : null,
    tailOnly,
  );
}

function persistRevocation(s: Session, revocation: Revocation | null, tailOnly: boolean): void {
  const spliced = revocation ? spliceRevokedRecords(s, revocation) : Promise.resolve(false);
  spliced
    .then((done) => {
      if (done) return;
      if (tailOnly) throw new Error("The cancelled input could not be located in the session tail");
      return rewriteSession(s);
    })
    .catch((error: unknown) => {
      s.append("revoke_persistence_failed", { error: errorMessage(error) });
      if (tailOnly)
        s.transcriptWriterHealth.recordFailure(sessionPathForCwd(s.storageCwd, s.id), error);
    });
}

function restoreChainHeadFromRecords(s: Session): void {
  for (let i = s.records.length - 1; i >= 0; i--) {
    const rec = s.records[i];
    if (!rec || !isTranscriptLinked(rec.type)) continue;
    if ("uuid" in rec && typeof rec.uuid === "string") s.chain.headUuid = rec.uuid;
    return;
  }
  s.chain.headUuid = null;
}

// The revoked records were appended together at the end of the conversation, so
// only the transcript from the first of them on is rewritten. Every other line in
// that tail survives, including usage, sidechains and later appends.
function spliceRevokedRecords(s: Session, revocation: Revocation): Promise<boolean> {
  const path = sessionPathForCwd(s.storageCwd, s.id);
  const stamp = s.stamp();
  return enqueueWrite(path, async () => {
    let handle: FileHandle;
    try {
      handle = await open(path, "r+");
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      const start = await firstRevokedLineStart(handle, { path, fileSize: size, revocation });
      if (start === null) return false;
      const index = offsetIndexCutAt(path, { offset: start, fileSize: size });
      const patch = revokedLinePatch({ revocation, stamp, index });
      try {
        await rewriteTail(handle, { path, start, fileSize: size, patchLine: patch.patchLine });
      } catch (error) {
        invalidateOffsetIndex(path);
        throw error;
      }
      if (s.chain.headUuid !== null && patch.removedParents.has(s.chain.headUuid)) {
        s.chain.headUuid = patch.removedParents.get(s.chain.headUuid) ?? null;
      }
      return true;
    } finally {
      await handle.close();
    }
  });
}

async function firstRevokedLineStart(
  handle: FileHandle,
  lookup: { path: string; fileSize: number; revocation: Revocation },
): Promise<number | null> {
  let start: number | null = null;
  for (const anchorUuid of lookup.revocation.keys()) {
    const anchor =
      (await anchorFromIndex(handle, {
        path: lookup.path,
        anchorUuid,
        fileSize: lookup.fileSize,
      })) ?? (await findAnchorLine(handle, { fileSize: lookup.fileSize, anchorUuid }));
    if (anchor !== null && (start === null || anchor.lineStart < start)) start = anchor.lineStart;
  }
  return start;
}

// Same tail durability as rewind: a tail that fits in memory is rewritten in place;
// a larger one is staged in a side file before the cut.
async function rewriteTail(
  handle: FileHandle,
  tail: { path: string; start: number; fileSize: number; patchLine: LinePatch },
): Promise<void> {
  if (tail.fileSize - tail.start > KEPT_TAIL_MAX_BYTES) {
    await spliceTailStreaming(handle, {
      path: tail.path,
      truncateAt: tail.start,
      head: Buffer.alloc(0),
      tailStart: tail.start,
      fileSize: tail.fileSize,
      patchLine: tail.patchLine,
    });
    return;
  }
  const text = (await readRange(handle, { start: tail.start, end: tail.fileSize })).toString(
    "utf8",
  );
  const patched = Buffer.from(patchSegment(text, tail.patchLine), "utf8");
  await handle.truncate(tail.start);
  if (patched.length > 0) await handle.write(patched, 0, patched.length, tail.start);
}

/**
 * Drops each revoked line (or swaps in its receipt), points the lines that hung off
 * it at its own parent, and records every kept line in the offset index.
 */
function revokedLinePatch(context: {
  revocation: Revocation;
  stamp: SessionStamp;
  index: SessionOffsetIndex | null;
}): { patchLine: LinePatch; removedParents: ReadonlyMap<string, string | null> } {
  const removedParents = new Map<string, string | null>();
  const keep = (line: string, uuid: string | null): string => {
    if (context.index) {
      recordAppendedLine(context.index, uuid, Buffer.byteLength(line, "utf8") + 1);
    }
    return line;
  };
  const patchLine = (line: string): string | null => {
    const envelope = parseLineEnvelope(line);
    if (!envelope) return keep(line, null);
    const uuid = typeof envelope.uuid === "string" ? envelope.uuid : null;
    const declaredParent = typeof envelope.parentUuid === "string" ? envelope.parentUuid : null;
    let parent = declaredParent;
    while (parent !== null && removedParents.has(parent))
      parent = removedParents.get(parent) ?? null;
    if (uuid !== null && context.revocation.has(uuid)) {
      removedParents.set(uuid, parent);
      const receipt = context.revocation.get(uuid);
      return receipt
        ? keep(serializeRecord(receipt, new SessionChain(), context.stamp), null)
        : null;
    }
    if (declaredParent === null || parent === declaredParent) return keep(line, uuid);
    return keep(reparentLine(line, declaredParent, parent), uuid);
  };
  return { patchLine, removedParents };
}

function reparentLine(line: string, from: string, to: string | null): string {
  const needle = `"parentUuid":"${from}"`;
  const at = line.indexOf(needle);
  if (at === -1) return line;
  const replacement = `"parentUuid":${to === null ? "null" : `"${to}"`}`;
  return line.slice(0, at) + replacement + line.slice(at + needle.length);
}
