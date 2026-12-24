import { type MetaEntry, queueBackgroundPreTurnEntries } from "@/engine/queue/meta-messages.ts";
import {
  type Session,
  sessionHeldElsewhere,
  type VoiceChatTalkLine,
} from "@/engine/session/index.ts";
import {
  VOICE_CALL_RECORD_TOOL,
  voiceCallRecordId,
  voiceCallRecordResult,
  voiceCallTalkBlock,
  voiceRecordFollowsReminder,
  withVoiceCallTalk,
  withVoiceCallTalkReplaced,
} from "@/harness/routines/voice-conversation/index.ts";
import { standingCallTalk } from "./voice-chat-lines.ts";

/** The owner of the call's talk among what waits for the session's next turn. */
const CALL_TALK_OWNER = "voice-call-talk";

/**
 * How a session written before talk reached the model line by line told it a whole call, at
 * hang-up: talk kept before such a reminder was told by it.
 */
const HANG_UP_SUMMARY_OPENING = "<system-reminder>\nThe user held a spoken conversation with the ";

/** A line of talk as the session keeps it: `id` is its record's. */
export interface KeptTalkLine {
  id: string;
  line: VoiceChatTalkLine;
  /** The voice that held the call, naming its lines. */
  voice: string;
  /** The earlier line of the same utterance whose words this one replaces. */
  revises?: VoiceChatTalkLine;
}

/**
 * Gives the session's model a line of talk at its next turn, as background that opens no turn:
 * a reminder and a software-made `VoiceCallRecord` call whose result holds the line. Lines said
 * before that turn reads them join the same record, in the order they were said. A line that
 * revises one still waiting there takes its place, so the model reads the utterance once; once
 * a turn has taken the earlier line, the model reads the revision after it as one more line.
 */
export function tellModelCallTalk(sessionId: string, kept: KeptTalkLine): void {
  const block = voiceCallTalkBlock(kept.line, kept.voice);
  const earlier = kept.revises ? voiceCallTalkBlock(kept.revises, kept.voice) : null;
  const extended = (result: string): string =>
    (earlier === null ? null : withVoiceCallTalkReplaced(result, earlier, block)) ??
    withVoiceCallTalk(result, block);
  const record: MetaEntry[] = [
    { kind: "text", text: voiceRecordFollowsReminder() },
    {
      kind: "tool_pair",
      callId: voiceCallRecordId(kept.id),
      toolName: VOICE_CALL_RECORD_TOOL,
      input: {},
      result: voiceCallRecordResult(block),
    },
  ];
  queueBackgroundPreTurnEntries(sessionId, CALL_TALK_OWNER, record, (newest) =>
    newest.kind === "tool_pair" ? { ...newest, result: extended(newest.result) } : null,
  );
}

/**
 * Talk the session kept after the last record of talk its model read: said before the
 * process holding the call ended, with no turn after it. A resume gives it to the next turn.
 */
export function untoldCallTalk(records: Session["records"]): KeptTalkLine[] {
  const toldThrough = records.findLastIndex(
    (record) =>
      (record.type === "tool_call" && record.tool_name === VOICE_CALL_RECORD_TOOL) ||
      (record.type === "user_message" && record.content.startsWith(HANG_UP_SUMMARY_OPENING)),
  );
  const untold = standingCallTalk(records.slice(toldThrough + 1));
  return [...untold].flatMap(([record, said]): KeptTalkLine[] => {
    // A line whose words expired was emptied: there is nothing left to tell.
    if (typeof record.uuid !== "string" || said.line.text.length === 0) return [];
    return [{ id: record.uuid, line: said.line, voice: said.provider }];
  });
}

/**
 * Gives the session's next turn the talk it kept and its model never read. Nothing while
 * another process holds the session: its call may still be telling that talk there.
 */
export function tellModelUntoldCallTalk(session: Session): void {
  if (sessionHeldElsewhere(session.id) !== null) return;
  for (const kept of untoldCallTalk(session.records)) tellModelCallTalk(session.id, kept);
}
