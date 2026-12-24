import { describe, expect, test } from "bun:test";
import type { SessionRecord } from "@/engine/session/index.ts";
import { sessionHistory } from "@/engine/voice/conversation-history.ts";

const at = (minute: number): string => `2027-01-02T03:${String(minute).padStart(2, "0")}:00.000Z`;

function said(conversationId: string, speaker: "user" | "model", text: string, minute: number) {
  return {
    type: "attachment",
    ts: at(minute),
    attachment: {
      type: "voice_chat_line",
      conversationId,
      provider: "Voice",
      line: { speaker, text, at: at(minute) },
    },
  } satisfies SessionRecord;
}

function closedCall(conversationId: string, minute: number): SessionRecord {
  return {
    type: "attachment",
    ts: at(minute),
    attachment: {
      type: "voice_chat",
      conversationId,
      provider: "Voice",
      startedAt: at(minute - 1),
      stoppedAt: at(minute),
      durationMs: 60_000,
      cause: "stopped",
      lines: [
        { speaker: "user", text: "Spoken question", at: at(minute - 1), becameWork: true },
        { speaker: "work", at: at(minute - 1), request: "Spoken question" },
        { speaker: "model", text: "Spoken answer", at: at(minute) },
      ],
    },
  };
}

describe("the session's history told to a call that opens", () => {
  test("gives each line an earlier call kept, where it was said, marked as spoken", () => {
    const history = sessionHistory([
      { type: "user_message", ts: at(1), content: "Typed question" },
      said("call-1", "user", "Spoken question", 2),
      said("call-1", "model", "Spoken answer", 3),
      { type: "assistant_message", ts: at(4), content: "Written answer" },
    ]);

    expect(history).toEqual([
      { speaker: "user", text: "Typed question", at: Date.parse(at(1)) },
      { speaker: "user", text: "Spoken question", at: Date.parse(at(2)), spoken: true },
      { speaker: "model", text: "Spoken answer", at: Date.parse(at(3)), spoken: true },
      { speaker: "model", text: "Written answer", at: Date.parse(at(4)) },
    ]);
  });

  test("gives an utterance whose final came twice once, where it was first said, in its final words", () => {
    const final = (text: string, minute: number) => {
      const record = said("call-1", "user", text, minute);
      return {
        ...record,
        attachment: {
          ...record.attachment,
          line: { ...record.attachment.line, turnId: "utterance-1" },
        },
      };
    };
    const history = sessionHistory([
      final("I need the list.", 1),
      { type: "assistant_message", ts: at(2), content: "Written meanwhile" },
      final("I need the list. Is it ready?", 3),
    ]);

    expect(history).toEqual([
      {
        speaker: "user",
        text: "I need the list. Is it ready?",
        at: Date.parse(at(1)),
        spoken: true,
      },
      { speaker: "model", text: "Written meanwhile", at: Date.parse(at(2)) },
    ]);
  });

  test("takes a call's lines from its closing record only when they were not kept one by one", () => {
    const history = sessionHistory([
      said("call-1", "user", "Kept line", 1),
      closedCall("call-1", 2),
      closedCall("call-2", 4),
    ]);

    expect(history.map((line) => line.text)).toEqual([
      "Kept line",
      "Spoken question",
      "Spoken answer",
    ]);
  });

  test("marks a request a call handed over and what the session wrote in its turn", () => {
    const history = sessionHistory([
      { type: "user_message", ts: at(1), content: "Handed over", fromVoice: true },
      { type: "assistant_message", ts: at(2), content: "Its answer" },
      { type: "user_message", ts: at(3), content: "Typed later" },
      { type: "assistant_message", ts: at(4), content: "Typed answer" },
    ]);

    expect(history.map((line) => line.handedOver === true)).toEqual([true, true, false, false]);
  });

  test("marks what came before the last compaction", () => {
    const history = sessionHistory([
      { type: "user_message", ts: at(1), content: "Before" },
      said("call-1", "model", "Said before", 2),
      { type: "compaction_mark", ts: at(3), summary_ref: "summary", trigger: "manual" },
      { type: "user_message", ts: at(4), content: "After" },
    ]);

    expect(history.map((line) => line.beforeCompaction === true)).toEqual([true, true, false]);
  });
});
