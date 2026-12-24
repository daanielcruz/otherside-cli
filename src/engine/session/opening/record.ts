import {
  type AttachmentRecord,
  type ConversationOpeningAttachment,
  lastCompactionBoundaryIndex,
  nowIso,
  type OpeningFileRecord,
  type SessionRecord,
} from "@/engine/session/record/index.ts";
import {
  clearSessionOpening,
  type OpeningFile,
  type SessionOpening,
  setSessionOpening,
} from "@/engine/translator/opening.ts";
import { isMemoryScope } from "@/kernel/std/types/memory.ts";
import { readModelListings } from "@/kernel/std/types/model-listing.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export const CONVERSATION_OPENING_ATTACHMENT_TYPE = "conversation_opening";

export function conversationOpeningRecord(opening: SessionOpening): AttachmentRecord {
  const attachment: ConversationOpeningAttachment = {
    type: CONVERSATION_OPENING_ATTACHMENT_TYPE,
    cwd: opening.cwd,
    files: opening.files.map(
      ({ path, scope, content }): OpeningFileRecord => ({
        path,
        scope,
        content,
      }),
    ),
    ...(opening.currentDate !== undefined ? { currentDate: opening.currentDate } : {}),
    ...(opening.gitStatus !== undefined ? { gitStatus: opening.gitStatus } : {}),
    ...(opening.scratchpad !== undefined ? { scratchpad: opening.scratchpad } : {}),
    ...(opening.modelListings !== undefined ? { modelListings: opening.modelListings } : {}),
  };
  return {
    type: "attachment",
    ts: nowIso(),
    attachment,
  };
}

export function isConversationOpeningAttachment(
  attachment: unknown,
): attachment is { type: typeof CONVERSATION_OPENING_ATTACHMENT_TYPE } & Record<string, unknown> {
  return isRecord(attachment) && attachment.type === CONVERSATION_OPENING_ATTACHMENT_TYPE;
}

function readOpeningFile(value: unknown): OpeningFile | null {
  if (!isRecord(value)) return null;
  if (typeof value.path !== "string" || typeof value.content !== "string") return null;
  if (!isMemoryScope(value.scope)) return null;
  return {
    path: value.path,
    scope: value.scope,
    content: value.content,
  };
}

export function readConversationOpeningAttachment(attachment: unknown): SessionOpening | null {
  if (!isConversationOpeningAttachment(attachment)) return null;
  if (typeof attachment.cwd !== "string" || attachment.cwd.length === 0) return null;
  if (!Array.isArray(attachment.files)) return null;
  const files: OpeningFile[] = [];
  for (const entry of attachment.files) {
    const parsed = readOpeningFile(entry);
    if (parsed === null) return null;
    files.push(parsed);
  }
  if (attachment.currentDate !== undefined && typeof attachment.currentDate !== "string") {
    return null;
  }
  if (attachment.gitStatus !== undefined && typeof attachment.gitStatus !== "string") {
    return null;
  }
  if (attachment.scratchpad !== undefined && typeof attachment.scratchpad !== "string") {
    return null;
  }
  const modelListings = readModelListings(attachment.modelListings);
  return {
    cwd: attachment.cwd,
    files,
    ...(attachment.currentDate !== undefined ? { currentDate: attachment.currentDate } : {}),
    ...(attachment.gitStatus !== undefined ? { gitStatus: attachment.gitStatus } : {}),
    ...(attachment.scratchpad !== undefined ? { scratchpad: attachment.scratchpad } : {}),
    ...(modelListings !== null ? { modelListings } : {}),
  };
}

export function latestRecordedOpening(records: readonly SessionRecord[]): SessionOpening | null {
  const floor = lastCompactionBoundaryIndex(records) + 1;
  for (let index = records.length - 1; index >= floor; index -= 1) {
    const record = records[index];
    if (!record || record.type !== "attachment" || record.isSidechain === true) continue;
    const opening = readConversationOpeningAttachment(record.attachment);
    if (opening !== null) return opening;
  }
  return null;
}

export function restoreSessionOpening(
  sessionId: string,
  records: readonly SessionRecord[],
): SessionOpening | null {
  const opening = latestRecordedOpening(records);
  if (opening === null) {
    clearSessionOpening(sessionId);
    return null;
  }
  setSessionOpening(sessionId, opening);
  return opening;
}
