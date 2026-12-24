import { afterEach, describe, expect, test } from "bun:test";
import {
  discardMetaMessages,
  hasPendingMetaMessages,
  hasPreTurnMetaToOpenTurn,
  peekPreTurnMetaEntries,
  queuePreTurnMetaEntries,
  takePreTurnMetaEntries,
} from "@/engine/queue/meta-messages.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import { tellModelCallTalk, untoldCallTalk } from "@/engine/voice/call-talk.ts";
import { voiceChatLineRecord } from "@/engine/voice/voice-chat-lines.ts";

const SESSION_ID = "call-talk-session";
const TS = "2030-01-01T19:00:00.000Z";

afterEach(() => discardMetaMessages(SESSION_ID));

function say(id: string, speaker: "user" | "model", text: string): void {
  tellModelCallTalk(SESSION_ID, { id, line: { speaker, text, at: TS }, voice: "Voice" });
}

function waitingEntries() {
  return takePreTurnMetaEntries(SESSION_ID).map((pending) => pending.entry);
}

describe("talk waiting for the session's next turn", () => {
  test("joins lines said before the turn reads them into one record named by the first", () => {
    say("line-1", "user", "First.");
    say("line-2", "model", "Second.");

    const [reminder, record, ...rest] = waitingEntries();

    expect(reminder?.kind).toBe("text");
    expect(record).toMatchObject({ kind: "tool_pair", callId: "voicecallrecord_line-1" });
    expect(
      record?.kind === "tool_pair" ? record.result.split("<voice-call-talk>") : [],
    ).toHaveLength(3);
    expect(rest).toEqual([]);
  });

  test("opens a new record for a line said after a submitted turn read the waiting one", () => {
    say("line-1", "user", "First.");
    peekPreTurnMetaEntries(SESSION_ID);
    say("line-2", "model", "Second.");

    const records = waitingEntries().filter((entry) => entry.kind === "tool_pair");

    expect(records.map((entry) => entry.kind === "tool_pair" && entry.callId)).toEqual([
      "voicecallrecord_line-1",
      "voicecallrecord_line-2",
    ]);
  });

  test("opens a new record after another entry waiting for the turn", () => {
    say("line-1", "user", "First.");
    queuePreTurnMetaEntries(SESSION_ID, "other", [{ kind: "text", text: "Other." }]);
    say("line-2", "model", "Second.");

    expect(waitingEntries().map((entry) => entry.kind)).toEqual([
      "text",
      "tool_pair",
      "text",
      "text",
      "tool_pair",
    ]);
  });

  test("puts a line's final words in the place of the words it revises while they wait", () => {
    const first = { speaker: "user" as const, text: "I need.", at: TS, turnId: "u-1" };
    tellModelCallTalk(SESSION_ID, { id: "line-1", line: first, voice: "Voice" });
    say("line-2", "model", "Go ahead.");
    tellModelCallTalk(SESSION_ID, {
      id: "line-3",
      line: { ...first, text: "I need it." },
      voice: "Voice",
      revises: first,
    });

    const [, record] = waitingEntries();

    expect(record?.kind === "tool_pair" ? record.result.split("\n").slice(1) : []).toEqual([
      "<voice-call-talk>",
      "User (voice): I need it.",
      "</voice-call-talk>",
      "<voice-call-talk>",
      "Voice (voice): Go ahead.",
      "</voice-call-talk>",
    ]);
  });

  test("never opens a turn or wakes the session by itself", () => {
    say("line-1", "user", "First.");

    expect(hasPreTurnMetaToOpenTurn(SESSION_ID)).toBe(false);
    expect(hasPendingMetaMessages(SESSION_ID)).toBe(false);
  });
});

describe("talk a resumed session's model never read", () => {
  const line = (text: string): SessionRecord =>
    voiceChatLineRecord("call-a", "Voice", { speaker: "user", text, at: TS });
  const final = (text: string): SessionRecord =>
    voiceChatLineRecord("call-a", "Voice", { speaker: "user", text, at: TS, turnId: "u-1" });
  const told: SessionRecord = {
    type: "tool_call",
    ts: TS,
    call_id: "voicecallrecord_x",
    tool_name: "VoiceCallRecord",
    args: {},
  };

  test("gives an utterance whose final came twice once, in its final words", () => {
    const records = [final("I need."), final("I need it.")];

    expect(untoldCallTalk(records).map((kept) => kept.line.text)).toEqual(["I need it."]);
  });

  test("gives the final words of an utterance whose first words the model already read", () => {
    const records = [final("I need."), told, final("I need it.")];

    expect(untoldCallTalk(records).map((kept) => kept.line.text)).toEqual(["I need it."]);
  });

  test("is every line kept after the last record of talk the model read", () => {
    const records: SessionRecord[] = [
      line("Told."),
      {
        type: "tool_call",
        ts: TS,
        call_id: "voicecallrecord_x",
        tool_name: "VoiceCallRecord",
        args: {},
      },
      line("Untold."),
    ];

    expect(untoldCallTalk(records).map((kept) => kept.line.text)).toEqual(["Untold."]);
  });

  test("leaves out talk a whole-call reminder told at hang-up", () => {
    const records: SessionRecord[] = [
      line("Told at hang-up."),
      {
        type: "user_message",
        ts: TS,
        content:
          "<system-reminder>\nThe user held a spoken conversation with the Voice voice in this session.",
        isMeta: true,
        modelOnly: true,
      },
    ];

    expect(untoldCallTalk(records)).toEqual([]);
  });

  test("leaves out a line whose words expired", () => {
    expect(untoldCallTalk([line("")])).toEqual([]);
  });

  test("names each line by its record and its call's voice", () => {
    const kept = line("Untold.");

    expect(untoldCallTalk([kept])).toEqual([
      {
        id: kept.type === "attachment" ? String(kept.uuid) : "",
        line: expect.any(Object),
        voice: "Voice",
      },
    ]);
  });
});
