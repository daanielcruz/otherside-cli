import {
  type AttachmentRecord,
  appendRecord,
  type Session,
  type SessionRecord,
  sessionHeldElsewhere,
  type VoiceChatAttachment,
  type VoiceChatLineAttachment,
  type VoiceChatTalkLine,
} from "@/engine/session/index.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closesSameUtterance, extendsAdjacentUserUtterance } from "./conversation/utterance.ts";
import { readVoiceChat, readVoiceChatStarted, voiceChatRecord } from "./voice-chat.ts";

/** One finished turn of a call, kept in the session the moment it was said. */
export function voiceChatLineRecord(
  conversationId: string,
  provider: string,
  line: VoiceChatTalkLine,
): AttachmentRecord & { uuid: string } {
  return {
    type: "attachment",
    ts: line.at,
    uuid: crypto.randomUUID(),
    attachment: { type: "voice_chat_line", conversationId, provider, line: { ...line } },
  };
}

function readTalkLine(line: unknown): VoiceChatTalkLine | null {
  if (!isRecord(line) || typeof line.at !== "string" || typeof line.text !== "string") return null;
  if (line.speaker !== "user" && line.speaker !== "model") return null;
  return {
    speaker: line.speaker,
    text: line.text,
    at: line.at,
    ...(line.interrupted === true ? { interrupted: true as const } : {}),
    ...(typeof line.turnId === "string" ? { turnId: line.turnId } : {}),
  };
}

export function readVoiceChatLine(attachment: unknown): VoiceChatLineAttachment | null {
  if (!isRecord(attachment) || attachment.type !== "voice_chat_line") return null;
  const { conversationId, provider } = attachment;
  if (typeof conversationId !== "string" || conversationId.length === 0) return null;
  if (typeof provider !== "string") return null;
  const line = readTalkLine(attachment.line);
  return line === null ? null : { type: "voice_chat_line", conversationId, provider, line };
}

/**
 * The line each `voice_chat_line` record among `records` stands for once they are all read, in
 * the order the records hold them. A record that closes again the utterance its call's latest
 * user line closed holds that utterance's final words: they replace that line's, which keeps its
 * place, and the later record stands for nothing.
 */
export function standingCallTalk(
  records: readonly SessionRecord[],
): Map<AttachmentRecord, VoiceChatLineAttachment> {
  const standing = new Map<AttachmentRecord, VoiceChatLineAttachment>();
  const latestUserLines = new Map<string, AttachmentRecord>();
  const lastCallLines = new Map<string, AttachmentRecord>();
  for (const record of records) {
    if (record.type !== "attachment") continue;
    const said = readVoiceChatLine(record.attachment);
    if (said === null) continue;
    const latest = latestUserLines.get(said.conversationId);
    const earlier = latest && standing.get(latest);
    const adjacent = latest !== undefined && lastCallLines.get(said.conversationId) === latest;
    if (
      latest &&
      earlier &&
      (closesSameUtterance(earlier.line, said.line) ||
        (adjacent && extendsAdjacentUserUtterance(earlier.line, said.line)))
    ) {
      const revisedLine: VoiceChatTalkLine = {
        ...earlier.line,
        text: said.line.text,
        ...(said.line.turnId !== undefined ? { turnId: said.line.turnId } : {}),
      };
      standing.set(latest, { ...earlier, line: revisedLine });
      lastCallLines.set(said.conversationId, latest);
      continue;
    }
    standing.set(record, said);
    lastCallLines.set(said.conversationId, record);
    if (said.line.speaker === "user") latestUserLines.set(said.conversationId, record);
  }
  return standing;
}

interface OpenChat {
  provider: string;
  startedAt?: string;
  lines: VoiceChatTalkLine[];
}

function lostVoiceChat(conversationId: string, open: OpenChat): VoiceChatAttachment[] {
  const first = open.lines[0];
  const last = open.lines.at(-1);
  if (!first || !last) return [];
  const startedAt = open.startedAt ?? first.at;
  const durationMs = Date.parse(last.at) - Date.parse(startedAt);
  return [
    {
      type: "voice_chat",
      conversationId,
      provider: open.provider,
      startedAt,
      stoppedAt: last.at,
      durationMs: Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0,
      cause: "lost",
      lines: open.lines,
    },
  ];
}

/**
 * The calls whose talk the records hold line by line with no closing record: calls the
 * process holding them did not live to close. Each comes back as a call that was lost,
 * ended at its last line, oldest first.
 */
export function unfinishedVoiceChats(records: readonly SessionRecord[]): VoiceChatAttachment[] {
  const openChats = new Map<string, OpenChat>();
  const closedIds = new Set<string>();
  const talk = standingCallTalk(records);
  for (const record of records) {
    if (record.type !== "attachment") continue;
    const started = readVoiceChatStarted(record.attachment);
    if (started !== null && started.conversationId.length > 0) {
      const open = openChats.get(started.conversationId);
      if (open) open.startedAt = started.startedAt;
      else {
        const { provider, startedAt } = started;
        openChats.set(started.conversationId, { provider, startedAt, lines: [] });
      }
      continue;
    }
    const said = talk.get(record);
    if (said !== undefined) {
      const open = openChats.get(said.conversationId) ?? { provider: said.provider, lines: [] };
      open.lines.push(said.line);
      openChats.set(said.conversationId, open);
      continue;
    }
    const closed = readVoiceChat(record.attachment);
    if (closed !== null) closedIds.add(closed.conversationId);
  }
  return [...openChats].flatMap(([conversationId, open]) =>
    closedIds.has(conversationId) ? [] : lostVoiceChat(conversationId, open),
  );
}

/** Calls a holder in this process closed or is closing: their closing record is its to write. */
const holderClosedIds = new Set<string>();
const pendingClosings = new Set<Promise<void>>();
/** How long a resume waits for closing records still being written before it goes on. */
const CLOSING_WAIT_MS = 2_000;

async function pendingClosingsSettled(): Promise<void> {
  if (pendingClosings.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waitedEnough = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, CLOSING_WAIT_MS);
  });
  await Promise.race([Promise.all(pendingClosings), waitedEnough]);
  clearTimeout(timer);
}

/**
 * Tells that a call's own holder is writing its closing record, done when `closing` settles,
 * so nothing else closes that call as lost.
 */
export function holderClosesVoiceChat(conversationId: string, closing: Promise<void>): void {
  holderClosedIds.add(conversationId);
  const settled = closing.catch(() => {}).finally(() => pendingClosings.delete(settled));
  pendingClosings.add(settled);
}

/**
 * Closes each call the session's records left unfinished, as a lost call. Closing records
 * still being written in this process are waited for first, for a bounded time, and a call
 * closed by its holder is left to it. Nothing is closed while the records are only part of
 * the session or another process holds it: the call may be alive there.
 */
export async function closeUnfinishedVoiceChats(session: Session): Promise<void> {
  await pendingClosingsSettled();
  if (session.recordsArePartial || sessionHeldElsewhere(session.id) !== null) return;
  for (const chat of unfinishedVoiceChats(session.records)) {
    if (holderClosedIds.has(chat.conversationId)) continue;
    await appendRecord(session, voiceChatRecord(chat));
  }
}
