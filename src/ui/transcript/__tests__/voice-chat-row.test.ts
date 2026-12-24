import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type {
  AttachmentRecord,
  SessionRecord,
  VoiceChatAttachment,
} from "@/engine/session/index.ts";
import { stringWidth } from "@/terminal-runtime";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Glyph } from "@/ui/theme/theme.ts";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { entryLines, renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";
import type { TranscriptEntry } from "@/ui/transcript/types.ts";

const WIDTH = 124;
const STARTED = "2030-01-01T19:02:00.000Z";
const STOPPED = "2030-01-01T19:06:12.000Z";

function renderTranscript(
  entries: readonly TranscriptEntry[],
  width = WIDTH,
  presentation: TranscriptPresentation = "compact",
): string[] {
  return renderSettledEntries(width, mapTranscriptEntries(entries), presentation).map((row) =>
    stripAnsi(row).trimEnd(),
  );
}

describe("a spoken conversation in the transcript", () => {
  it("keeps spoken lines out of the chat and wraps them in the detailed transcript", () => {
    const userRows = renderTranscript([
      { id: "v_1", kind: "voice_line", title: "User", text: "Can you hear me?" },
    ]);
    const modelRows = entryLines(
      {
        kind: "voice_line",
        speaker: "Claude",
        text: "Yes, I can hear you. What would you like to do?",
      },
      WIDTH,
      "detailed",
    ).map((row) => stripAnsi(row).trimEnd());

    expect(userRows).toEqual([]);
    expect(modelRows).toEqual(["Claude (voice): Yes, I can hear you. What would you like to do?"]);

    const wrapped = entryLines(
      {
        kind: "voice_line",
        speaker: "Claude",
        text: "Done, notes.txt was created with the word hello in the workspace folder.",
      },
      40,
      "detailed",
    ).map((row) => stripAnsi(row).trimEnd());
    expect(wrapped.length).toBeGreaterThan(1);
    expect(wrapped.join(" ")).toBe(
      "Claude (voice): Done, notes.txt was created with the word hello in the workspace folder.",
    );
    for (const row of wrapped) {
      expect(row.startsWith(" ")).toBe(false);
      expect(stringWidth(row)).toBeLessThanOrEqual(40);
    }
  });

  it("renders two lines of talk, a spoken request, its answer and a voice line after it, and resumes identically", () => {
    const writeInput = { file_path: resolve("/workspace/notes.txt"), content: "hello\n" };
    const liveEntries: TranscriptEntry[] = [
      { id: "v_1", kind: "voice_line", title: "User", text: "Can you hear me?" },
      {
        id: "v_2",
        kind: "voice_line",
        title: "Claude",
        text: "Yes, I can hear you. What would you like to do?",
      },
      {
        id: "u_1",
        kind: "user",
        text: "Create a file named notes.txt with the word hello.",
      },
      {
        id: "r_w1",
        kind: "tool",
        title: "Write",
        input: JSON.stringify(writeInput),
        text: "Wrote 1 line to notes.txt",
        isError: false,
      },
      {
        id: "a_1",
        kind: "assistant",
        text: 'Created notes.txt with "hello".',
      },
      {
        id: "v_3",
        kind: "voice_line",
        title: "Claude",
        text: "Done, notes.txt was created with the word hello.",
      },
    ];

    const chat: VoiceChatAttachment = {
      type: "voice_chat",
      conversationId: "00000000-0000-4000-8000-000000000001",
      provider: "Claude",
      startedAt: STARTED,
      stoppedAt: STOPPED,
      durationMs: 252_000,
      cause: "stopped",
      lines: [
        { speaker: "user", text: "Can you hear me?", at: STARTED },
        {
          speaker: "model",
          text: "Yes, I can hear you. What would you like to do?",
          at: STARTED,
        },
        {
          speaker: "work",
          at: STARTED,
          request: "Create a file named notes.txt with the word hello.",
          answer: 'Created notes.txt with "hello".',
        },
        {
          speaker: "model",
          text: "Done, notes.txt was created with the word hello.",
          at: STARTED,
        },
      ],
    };

    const records: SessionRecord[] = [
      {
        type: "attachment",
        ts: STARTED,
        attachment: {
          type: "voice_chat_started",
          conversationId: chat.conversationId,
          provider: "Claude",
          startedAt: STARTED,
        },
      },
      {
        type: "user_message",
        ts: STARTED,
        uuid: "00000000-0000-4000-8000-000000000010",
        content:
          "<voice_instructions>context</voice_instructions>\nCreate a file named notes.txt with the word hello.",
        fromVoice: true,
      },
      {
        type: "tool_call",
        ts: STARTED,
        call_id: "w1",
        tool_name: "Write",
        args: writeInput,
      },
      {
        type: "tool_result",
        ts: STARTED,
        call_id: "w1",
        result: "Wrote 1 line to notes.txt",
        is_error: false,
      },
      {
        type: "assistant_message",
        ts: STARTED,
        content: 'Created notes.txt with "hello".',
      },
      { type: "attachment", ts: STOPPED, attachment: chat },
    ];

    const liveRows = renderTranscript(liveEntries, WIDTH, "detailed");
    const resumedEntries = sessionRecordsToTranscript(records);
    const resumedRows = renderTranscript(resumedEntries, WIDTH, "detailed");
    expect(renderTranscript(resumedEntries)).toEqual(
      renderTranscript(liveEntries.filter((entry) => entry.kind !== "voice_line")),
    );

    expect(liveRows).toEqual([
      "",
      "User (voice): Can you hear me?",
      "",
      "Claude (voice): Yes, I can hear you. What would you like to do?",
      "",
      "❯ Create a file named notes.txt with the word hello.",
      "",
      `${Glyph.bullet} Write(${writeInput.file_path})`,
      "  └ Wrote 1 line to notes.txt",
      "",
      `${Glyph.bullet} Created notes.txt with "hello".`,
      "",
      "Claude (voice): Done, notes.txt was created with the word hello.",
    ]);
    expect(resumedRows).toEqual(liveRows);
    expect(resumedRows.join("\n")).not.toContain("Voice transcript");
    expect(resumedEntries.some((entry) => entry.kind === "voice_chat")).toBe(false);
  });

  it("leaves out on resume a spoken line that became work: its prompt row carries the words", () => {
    const chat: VoiceChatAttachment = {
      type: "voice_chat",
      conversationId: "00000000-0000-4000-8000-000000000003",
      provider: "Claude",
      startedAt: STARTED,
      stoppedAt: STOPPED,
      durationMs: 252_000,
      cause: "stopped",
      lines: [
        { speaker: "user", text: "Can you hear me?", at: STARTED },
        { speaker: "model", text: "Yes, I can.", at: STARTED },
        { speaker: "user", text: "List the files here.", at: STARTED, becameWork: true },
        { speaker: "work", at: STARTED, request: "List the files here." },
        { speaker: "model", text: "There are three files.", at: STARTED },
      ],
    };
    const records: AttachmentRecord[] = [
      {
        type: "attachment",
        ts: STARTED,
        attachment: {
          type: "voice_chat_started",
          conversationId: chat.conversationId,
          provider: "Claude",
          startedAt: STARTED,
        },
      },
      { type: "attachment", ts: STOPPED, attachment: chat },
    ];
    expect(
      sessionRecordsToTranscript(records).map((entry) => [entry.kind, entry.title, entry.text]),
    ).toEqual([
      ["voice_line", "User", "Can you hear me?"],
      ["voice_line", "Claude", "Yes, I can."],
      ["voice_line", "Claude", "There are three files."],
    ]);
  });

  it("shows a spoken request once when its visible turn has no line identifier", () => {
    const request = "Count the files.";
    const chat: VoiceChatAttachment = {
      type: "voice_chat",
      conversationId: "00000000-0000-4000-8000-000000000003",
      provider: "Codex",
      startedAt: STARTED,
      stoppedAt: STOPPED,
      durationMs: 252_000,
      cause: "stopped",
      lines: [
        { speaker: "user", text: request, at: STARTED },
        { speaker: "model", text: "Which directory?", at: STARTED },
        { speaker: "user", text: request, at: STARTED },
        { speaker: "work", request, at: STARTED },
        { speaker: "model", text: "Three files.", at: STOPPED },
      ],
    };
    const entries = sessionRecordsToTranscript([
      {
        type: "user_message",
        ts: STARTED,
        fromVoice: true,
        content: `<voice_instructions>context</voice_instructions>\n${request}`,
      },
      { type: "attachment", ts: STOPPED, attachment: chat },
    ]);
    expect(renderTranscript(entries).filter(Boolean)).toEqual([`❯ ${request}`]);
    expect(renderTranscript(entries, WIDTH, "detailed").filter(Boolean)).toEqual([
      `User (voice): ${request}`,
      "Codex (voice): Which directory?",
      `❯ ${request}`,
      "Codex (voice): Three files.",
    ]);
    expect(chat.lines).toHaveLength(5);
  });

  it("resumes a call with no work turn as plain talk rows in spoken order", () => {
    const chat: VoiceChatAttachment = {
      type: "voice_chat",
      conversationId: "00000000-0000-4000-8000-000000000002",
      provider: "Codex",
      startedAt: STARTED,
      stoppedAt: STOPPED,
      durationMs: 252_000,
      cause: "stopped",
      lines: [
        { speaker: "user", text: "List the files here.", at: STARTED },
        {
          speaker: "work",
          at: STARTED,
          request: "List the files here.",
          answer: "Three files.",
        },
        { speaker: "model", text: "There are three files.", at: STARTED },
      ],
    };
    const records: AttachmentRecord[] = [
      {
        type: "attachment",
        ts: STARTED,
        attachment: {
          type: "voice_chat_started",
          conversationId: chat.conversationId,
          provider: "Codex",
          startedAt: STARTED,
        },
      },
      { type: "attachment", ts: STOPPED, attachment: chat },
    ];
    const entries = sessionRecordsToTranscript(records);
    expect(entries.map((entry) => [entry.kind, entry.title, entry.text])).toEqual([
      ["voice_line", "User", "List the files here."],
      ["voice_line", "Codex", "There are three files."],
    ]);
    expect(renderTranscript(entries)).toEqual([]);
    expect(renderTranscript(entries, WIDTH, "detailed")).toEqual([
      "",
      "User (voice): List the files here.",
      "",
      "Codex (voice): There are three files.",
    ]);
  });
});
