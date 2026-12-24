import {
  type AttachmentRecord,
  lastCompactionBoundaryIndex,
  type SessionRecord,
  type VoiceChatLineAttachment,
  type VoiceChatTalkLine,
} from "@/engine/session/index.ts";
import { readVoiceChat } from "./voice-chat.ts";
import { readVoiceChatLine, standingCallTalk } from "./voice-chat-lines.ts";

/** One line of the session's history, as a call that opens is told of it. */
export interface SpokenHistoryLine {
  speaker: "user" | "model";
  text: string;
  at?: number;
  /** Said aloud on an earlier call of the session, not written. */
  spoken?: true;
  /** A request an earlier call handed over, or what the session wrote in the turn it opened. */
  handedOver?: true;
  /** Written before the session's last compaction, which its summary replaced. */
  beforeCompaction?: true;
}

/**
 * What the user and the model said in the session's main conversation, oldest first: what
 * was written, and what earlier calls said aloud. A call kept line by line gives each line
 * where it was said; an older call, kept only whole, gives its lines where it ended.
 */
export function sessionHistory(records: readonly SessionRecord[]): SpokenHistoryLine[] {
  const reader = new HistoryReader(callsKeptLineByLine(records), standingCallTalk(records));
  const boundary = lastCompactionBoundaryIndex(records);
  return records.flatMap((record, index) => {
    const lines = reader.read(record);
    if (index >= boundary) return lines;
    return lines.map((line) => ({ ...line, beforeCompaction: true as const }));
  });
}

/** Reads the records in order, minding whether the turn they are in was opened by a call. */
class HistoryReader {
  private inHandedOverTurn = false;

  constructor(
    private readonly keptLineByLine: ReadonlySet<string>,
    private readonly talk: ReadonlyMap<AttachmentRecord, VoiceChatLineAttachment>,
  ) {}

  read(record: SessionRecord): SpokenHistoryLine[] {
    if (record.type === "attachment") return this.spoken(record);
    if (!isOwnWords(record)) return [];
    if (record.type !== "user_message" && record.type !== "assistant_message") return [];
    if (record.type === "user_message") this.inHandedOverTurn = record.fromVoice === true;
    const text = record.content.trim();
    if (text.length === 0) return [];
    return [
      {
        speaker: record.type === "user_message" ? "user" : "model",
        text,
        ...timeOf(record.ts),
        ...(this.inHandedOverTurn ? { handedOver: true as const } : {}),
      },
    ];
  }

  private spoken(record: AttachmentRecord): SpokenHistoryLine[] {
    const said = this.talk.get(record);
    if (said !== undefined) return spokenLine(said.line);
    const call = readVoiceChat(record.attachment);
    if (call === null || this.keptLineByLine.has(call.conversationId)) return [];
    return call.lines.flatMap((line) => (line.speaker === "work" ? [] : spokenLine(line)));
  }
}

/** Calls whose lines were kept one by one: those lines stand in the session where they were said. */
function callsKeptLineByLine(records: readonly SessionRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    if (record.type !== "attachment") continue;
    const said = readVoiceChatLine(record.attachment);
    if (said !== null) ids.add(said.conversationId);
  }
  return ids;
}

function isOwnWords(record: SessionRecord): boolean {
  return (
    !("isSidechain" in record && record.isSidechain) &&
    !("agentId" in record && record.agentId) &&
    !("isMeta" in record && record.isMeta)
  );
}

function spokenLine(line: VoiceChatTalkLine): SpokenHistoryLine[] {
  const text = line.text.trim();
  if (text.length === 0) return [];
  return [{ speaker: line.speaker, text, ...timeOf(line.at), spoken: true }];
}

function timeOf(at: string): { at?: number } {
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? { at: parsed } : {};
}
