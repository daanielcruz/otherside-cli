import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, type SessionRecord } from "@/engine/session/index.ts";
import {
  endedVoiceChat,
  voiceChatRecord,
  voiceChatStartedRecord,
} from "@/engine/voice/voice-chat.ts";
import {
  closeUnfinishedVoiceChats,
  holderClosesVoiceChat,
  readVoiceChatLine,
  unfinishedVoiceChats,
  voiceChatLineRecord,
} from "@/engine/voice/voice-chat-lines.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { voiceChatUpdates } from "@/modes/acp/session/history.ts";

const STARTED_AT = Date.parse("2030-01-01T19:00:00.000Z");
const FIRST_LINE_AT = "2030-01-01T19:00:02.000Z";
const LAST_LINE_AT = "2030-01-01T19:00:09.000Z";

function unfinishedCall(conversationId: string): SessionRecord[] {
  return [
    voiceChatStartedRecord(conversationId, "Placeholder", STARTED_AT),
    voiceChatLineRecord(conversationId, "Placeholder", {
      speaker: "user",
      text: "Which port does it use?",
      at: FIRST_LINE_AT,
    }),
    voiceChatLineRecord(conversationId, "Placeholder", {
      speaker: "model",
      text: "Port eight thousand",
      at: LAST_LINE_AT,
      interrupted: true,
    }),
  ];
}

describe("a call's talk kept line by line", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "voice-chat-lines-"));
  });

  afterEach(() => {
    removeScratch(root);
  });

  it("reads back the line it wrote and refuses one with no call, speaker or time", () => {
    const [, first] = unfinishedCall("call-a");
    const attachment = first?.type === "attachment" ? first.attachment : null;
    expect(readVoiceChatLine(attachment)).toEqual({
      type: "voice_chat_line",
      conversationId: "call-a",
      provider: "Placeholder",
      line: { speaker: "user", text: "Which port does it use?", at: FIRST_LINE_AT },
    });
    const line = { speaker: "user", text: "Hello", at: FIRST_LINE_AT };
    const stored = { type: "voice_chat_line", conversationId: "call-a", provider: "Placeholder" };
    expect(readVoiceChatLine({ ...stored, conversationId: "", line })).toBeNull();
    expect(readVoiceChatLine({ ...stored, line: { ...line, speaker: "work" } })).toBeNull();
    expect(readVoiceChatLine({ ...stored, line: { speaker: "user", text: "Hello" } })).toBeNull();
    expect(readVoiceChatLine({ type: "voice_chat", lines: [] })).toBeNull();
  });

  it("turns lines with no closing record into a lost call that ended at its last line", () => {
    expect(unfinishedVoiceChats(unfinishedCall("call-a"))).toEqual([
      {
        type: "voice_chat",
        conversationId: "call-a",
        provider: "Placeholder",
        startedAt: "2030-01-01T19:00:00.000Z",
        stoppedAt: LAST_LINE_AT,
        durationMs: 9_000,
        cause: "lost",
        lines: [
          { speaker: "user", text: "Which port does it use?", at: FIRST_LINE_AT },
          { speaker: "model", text: "Port eight thousand", at: LAST_LINE_AT, interrupted: true },
        ],
      },
    ]);
  });

  it("reads a later line of the same call and utterance as the final words of the earlier one, in its place", () => {
    const line = (conversationId: string, text: string, at: string, turnId?: string) =>
      voiceChatLineRecord(conversationId, "Placeholder", {
        speaker: "user",
        text,
        at,
        ...(turnId ? { turnId } : {}),
      });
    const [chat] = unfinishedVoiceChats([
      voiceChatStartedRecord("call-a", "Placeholder", STARTED_AT),
      line("call-a", "I need the list.", FIRST_LINE_AT, "utterance-1"),
      line("call-b", "Another call.", FIRST_LINE_AT, "utterance-1"),
      line("call-a", "I need the list. Is it ready?", LAST_LINE_AT, "utterance-1"),
    ]);
    expect(chat?.lines).toEqual([
      {
        speaker: "user",
        text: "I need the list. Is it ready?",
        at: FIRST_LINE_AT,
        turnId: "utterance-1",
      },
    ]);
  });

  it("keeps each line of another utterance or with no utterance named as a line of its own", () => {
    const line = (text: string, turnId?: string) =>
      voiceChatLineRecord("call-a", "Placeholder", {
        speaker: "user",
        text,
        at: FIRST_LINE_AT,
        ...(turnId ? { turnId } : {}),
      });
    const [chat] = unfinishedVoiceChats([
      line("First.", "user-1"),
      line("Second.", "user-2"),
      line("Third."),
      line("Fourth."),
    ]);
    expect(chat?.lines.map((said) => ("text" in said ? said.text : ""))).toEqual([
      "First.",
      "Second.",
      "Third.",
      "Fourth.",
    ]);
  });

  it("merges adjacent cumulative user lines with new turnIds and blocks merge across a model line", () => {
    const line = (
      conversationId: string,
      speaker: "user" | "model",
      text: string,
      at: string,
      turnId: string,
    ) => voiceChatLineRecord(conversationId, "Placeholder", { speaker, text, at, turnId });

    const [merged] = unfinishedVoiceChats([
      voiceChatStartedRecord("call-a", "Placeholder", STARTED_AT),
      line("call-a", "user", "Read the readme.", FIRST_LINE_AT, "user-1"),
      line("call-b", "model", "Other call.", FIRST_LINE_AT, "reply-b"),
      line("call-a", "user", "Read the readme and check tests.", LAST_LINE_AT, "user-2"),
    ]);
    expect(merged?.lines).toEqual([
      {
        speaker: "user",
        text: "Read the readme and check tests.",
        at: FIRST_LINE_AT,
        turnId: "user-2",
      },
    ]);

    const [blocked] = unfinishedVoiceChats([
      voiceChatStartedRecord("call-a", "Placeholder", STARTED_AT),
      line("call-a", "user", "Read the readme.", FIRST_LINE_AT, "user-1"),
      line("call-a", "model", "Checking.", "2030-01-01T19:00:04.000Z", "reply-1"),
      line("call-a", "user", "Read the readme and check tests.", LAST_LINE_AT, "user-2"),
    ]);
    expect(blocked?.lines).toHaveLength(3);

    const [repeated] = unfinishedVoiceChats([
      line("call-a", "user", "Read the readme.", FIRST_LINE_AT, "user-1"),
      line("call-a", "user", "Read the readme.", LAST_LINE_AT, "user-2"),
    ]);
    expect(repeated?.lines).toHaveLength(2);
  });

  it("starts a lost call at its first line when the record of its start is missing", () => {
    const [chat] = unfinishedVoiceChats(unfinishedCall("call-a").slice(1));
    expect(chat).toMatchObject({ startedAt: FIRST_LINE_AT, durationMs: 7_000 });
  });

  it("leaves alone a call that has its closing record and one in which nothing was said", () => {
    const closing = voiceChatRecord(
      endedVoiceChat({
        conversationId: "call-a",
        provider: "Placeholder",
        startedAt: STARTED_AT,
        stoppedAt: STARTED_AT + 10_000,
        cause: "stopped",
        lines: [],
      }),
    );
    const silentCall = voiceChatStartedRecord("call-b", "Placeholder", STARTED_AT);
    expect(unfinishedVoiceChats([...unfinishedCall("call-a"), closing, silentCall])).toEqual([]);
  });

  it("gives a client's history nothing for a line's own record", () => {
    const [, line] = unfinishedCall("call-a");
    expect(line?.type === "attachment" ? voiceChatUpdates(line) : null).toEqual([]);
  });

  it("writes the closing record once and adds nothing to what the session's model reads", async () => {
    const session = new Session("voice-chat-lines", root);
    session.records.push(...unfinishedCall("call-a"));
    await closeUnfinishedVoiceChats(session);
    await closeUnfinishedVoiceChats(session);
    const closings = session.records.filter(
      (record) => record.type === "attachment" && record.attachment.type === "voice_chat",
    );
    expect(closings).toHaveLength(1);
    expect(session.messages).toEqual([]);
  });

  it("waits for a holder still closing its call and leaves that call to it, and closes nothing in a session read only in part", async () => {
    const session = new Session("voice-chat-lines-held", root);
    session.records.push(...unfinishedCall("call-a"));
    session.records.push(...unfinishedCall("call-b"));
    const closing = Promise.withResolvers<void>();
    holderClosesVoiceChat("call-a", closing.promise);
    let settled = false;
    const closedOthers = closeUnfinishedVoiceChats(session).then(() => {
      settled = true;
    });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    closing.resolve();
    await closedOthers;
    const closedIds = session.records.flatMap((record) =>
      record.type === "attachment" && record.attachment.type === "voice_chat"
        ? [record.attachment.conversationId]
        : [],
    );
    expect(closedIds).toEqual(["call-b"]);

    const partial = new Session("voice-chat-lines-partial", root);
    partial.records.push(...unfinishedCall("call-c"));
    partial.recordsArePartial = true;
    await closeUnfinishedVoiceChats(partial);
    expect(partial.records).toHaveLength(3);
    expect(partial.messages).toEqual([]);
  });
});
