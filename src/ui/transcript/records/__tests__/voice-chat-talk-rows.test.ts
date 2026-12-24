import { describe, expect, test } from "bun:test";
import type { AttachmentRecord } from "@/engine/session/index.ts";
import { voiceChatLineRecord } from "@/engine/voice/voice-chat-lines.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { voiceChatEntries } from "@/ui/transcript/records/voice-chat-entries.ts";

const AT = "2030-01-01T19:00:00.000Z";

function closedCall(lines: unknown[]): AttachmentRecord {
  return {
    type: "attachment",
    ts: AT,
    uuid: crypto.randomUUID(),
    attachment: {
      type: "voice_chat",
      conversationId: "call-a",
      provider: "Voice",
      startedAt: AT,
      stoppedAt: AT,
      durationMs: 1_000,
      cause: "stopped",
      lines,
    } as AttachmentRecord["attachment"],
  };
}

describe("a call's talk on resume", () => {
  test("draws nothing for a line's own record", () => {
    const line = voiceChatLineRecord("call-a", "Voice", { speaker: "user", text: "Said", at: AT });

    expect(sessionRecordsToTranscript([line])).toEqual([]);
  });

  test("draws a call whose old lines were emptied with only the lines still holding words", () => {
    const emptied = closedCall([
      { speaker: "user", text: "", at: AT },
      { speaker: "work", at: AT, request: "", answer: "Written answer" },
      { speaker: "model", text: "Kept reply", at: AT },
    ]);
    const whole = closedCall([{ speaker: "model", text: "Kept reply", at: AT }]);

    expect(voiceChatEntries("row", emptied)).toEqual(voiceChatEntries("row", whole));
  });

  test("draws no line for a call whose every line was emptied", () => {
    const emptied = closedCall([
      { speaker: "user", text: "", at: AT },
      { speaker: "model", text: "", at: AT },
    ]);

    expect(voiceChatEntries("row", emptied)).toEqual(voiceChatEntries("row", closedCall([])));
  });
});
