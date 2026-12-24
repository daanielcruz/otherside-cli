import type { AttachmentRecord, SessionRecord, VoiceChatLine } from "@/engine/session/index.ts";
import { readVoiceChat, readVoiceChatStarted, spokenRowText } from "@/engine/voice/voice-chat.ts";
import type { TranscriptEntry } from "@/ui/transcript/types";

type TalkLine = Exclude<VoiceChatLine, { speaker: "work" }>;

export interface VoiceChatReplayPlan {
  readonly beforeIndex: ReadonlyMap<number, TranscriptEntry[]>;
  readonly atIndex: ReadonlyMap<number, TranscriptEntry[]>;
}

export function voiceLineEntry(
  id: string,
  speaker: "user" | "model",
  voiceName: string,
  text: string,
): TranscriptEntry {
  return {
    id,
    kind: "voice_line",
    title: speaker === "user" ? "User" : voiceName,
    text,
  };
}

function talkEntries(
  idPrefix: string,
  lines: readonly TalkLine[],
  voiceName: string,
  offset = 0,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.becameWork) continue;
    const text = line.text.trim();
    if (text.length === 0) continue;
    entries.push(voiceLineEntry(`${idPrefix}_${offset + i}`, line.speaker, voiceName, text));
  }
  return entries;
}

function splitAtWork(lines: readonly VoiceChatLine[]): TalkLine[][] {
  const segments: TalkLine[][] = [[]];
  for (const line of lines) {
    if (line.speaker === "work") {
      segments.push([]);
    } else {
      segments.at(-1)?.push(line);
    }
  }
  return segments;
}

/** The talk a call's record holds, in order; none for a record of anything else. */
export function voiceChatTalk(record: AttachmentRecord): TalkLine[] {
  const chat = readVoiceChat(record.attachment);
  if (chat === null) return [];
  return chat.lines.filter((line): line is TalkLine => line.speaker !== "work");
}

export function voiceChatEntries(id: string, record: AttachmentRecord): TranscriptEntry[] | null {
  const started = readVoiceChatStarted(record.attachment);
  if (started !== null) return [];
  const chat = readVoiceChat(record.attachment);
  if (chat === null) return null;
  const talk = chat.lines.filter((line): line is TalkLine => line.speaker !== "work");
  return talkEntries(id, talk, chat.provider);
}

export function planVoiceChatReplay(records: readonly SessionRecord[]): VoiceChatReplayPlan {
  const beforeIndex = new Map<number, TranscriptEntry[]>();
  const atIndex = new Map<number, TranscriptEntry[]>();
  const startedByConversation = new Map<string, number>();
  let lastVoiceChatIndex = -1;

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record?.type !== "attachment") continue;
    const started = readVoiceChatStarted(record.attachment);
    if (started !== null) {
      if (started.conversationId.length > 0) {
        startedByConversation.set(started.conversationId, index);
      }
      continue;
    }
    const chat = readVoiceChat(record.attachment);
    if (chat === null) continue;
    const rangeStart =
      (chat.conversationId.length > 0
        ? startedByConversation.get(chat.conversationId)
        : undefined) ?? lastVoiceChatIndex;
    lastVoiceChatIndex = index;

    const workTurns: { index: number; text: string }[] = [];
    for (let cursor = rangeStart + 1; cursor < index; cursor += 1) {
      const candidate = records[cursor];
      if (
        candidate?.type === "user_message" &&
        candidate.fromVoice === true &&
        candidate.modelOnly !== true
      ) {
        workTurns.push({ index: cursor, text: spokenRowText(candidate.content) });
      }
    }

    const segments = splitAtWork(chat.lines);
    const placedBefore = Math.min(segments.length - 1, workTurns.length);
    const idPrefix = `rec_${index}`;
    let lineOffset = 0;

    for (let segIdx = 0; segIdx < placedBefore; segIdx += 1) {
      const segment = segments[segIdx] ?? [];
      const turn = workTurns[segIdx];
      if (!turn) continue;
      const lastUser = segment.findLastIndex((line) => line.speaker === "user");
      const spoken = segment[lastUser];
      if (spoken && !spoken.becameWork && spoken.text.trim().replace(/\s+/g, " ") === turn.text) {
        segment.splice(lastUser, 1);
      }
      const rows = talkEntries(idPrefix, segment, chat.provider, lineOffset);
      lineOffset += segment.length;
      if (rows.length > 0) {
        const existing = beforeIndex.get(turn.index) ?? [];
        beforeIndex.set(turn.index, [...existing, ...rows]);
      }
    }

    const trailing: TranscriptEntry[] = [];
    for (let segIdx = placedBefore; segIdx < segments.length; segIdx += 1) {
      const segment = segments[segIdx] ?? [];
      trailing.push(...talkEntries(idPrefix, segment, chat.provider, lineOffset));
      lineOffset += segment.length;
    }
    atIndex.set(index, trailing);
  }

  return { beforeIndex, atIndex };
}
