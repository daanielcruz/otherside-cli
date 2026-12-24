import { continueImportedSession, isImportedSession } from "@/engine/import/continue.ts";
import { appendRecords } from "@/engine/session/append.ts";
import { storedSessionStamp } from "@/engine/session/listing.ts";
import { readConversationOpeningAttachment } from "@/engine/session/opening/index.ts";
import { findSessionPath } from "@/engine/session/paths.ts";
import { loadSession } from "@/engine/session/reader.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { carriedCopy } from "@/engine/session/usage/store.ts";
import { openingAsSentBy } from "@/engine/translator/opening.ts";
import { uuidv4 } from "@/kernel/std/id.ts";

/**
 * The main conversation of a session, ready to append to another one under new
 * record ids. Copied responses are marked carried: the copy still knows how full
 * its context is, and usage totals count each response once. The opening is
 * copied as the source sent it, so the copy's requests begin with the same bytes.
 */
export function conversationCopy(
  sourceId: string,
  records: readonly SessionRecord[],
): SessionRecord[] {
  return records
    .filter(
      (record) =>
        record.type !== "session_meta" && !("isSidechain" in record && record.isSidechain),
    )
    .map((record) => namingScratchpad(sourceId, carriedCopy(withoutUuid(record))));
}

/** The copy's opening names the scratchpad the source's requests did, not the copy's own. */
function namingScratchpad(sourceId: string, record: SessionRecord): SessionRecord {
  if (record.type !== "attachment") return record;
  const opening = readConversationOpeningAttachment(record.attachment);
  if (opening === null) return record;
  const { scratchpad } = openingAsSentBy(sourceId, opening);
  return { ...record, attachment: { ...record.attachment, scratchpad } };
}

/**
 * Writes a new session beside the source holding a copy of its conversation and
 * its latest settings, and returns the new id. The source is only read. An
 * imported session is continued the way the import continues it.
 */
export async function copySession(sourceId: string): Promise<string> {
  if (isImportedSession(sourceId)) return (await continueImportedSession(sourceId)).sessionId;
  const path = findSessionPath(sourceId);
  if (path === null) throw new Error(`Session ${sourceId} was not found.`);
  const stamp = await storedSessionStamp(path);
  if (stamp === null) throw new Error(`Session ${sourceId} records no directory.`);
  const records = await loadSession(sourceId);
  const settings = records.findLast((record) => record.type === "session_meta");
  const copy = new Session(uuidv4(), stamp.cwd);
  if (stamp.branch !== null) copy.gitBranch = stamp.branch;
  await appendRecords(copy, [
    ...(settings !== undefined ? [withoutUuid(settings)] : []),
    ...conversationCopy(sourceId, records),
  ]);
  return copy.id;
}

function withoutUuid(record: SessionRecord): SessionRecord {
  const copy = structuredClone(record);
  if ("uuid" in copy) delete copy.uuid;
  return copy;
}
