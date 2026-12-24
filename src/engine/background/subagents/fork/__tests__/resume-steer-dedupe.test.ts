import { describe, expect, test } from "bun:test";
import { mergeResumedMessages } from "@/engine/background/subagents/resume-messages.ts";
import {
  announceAvailability,
  availabilityNoticeRecord,
} from "@/engine/session/availability/index.ts";
import { announcedAvailability } from "@/engine/session/availability/notice.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { Message } from "@/kernel/std/types/message.ts";

function userMessage(text: string, id?: string): Message {
  return {
    role: "user",
    content: [{ type: "text", text }],
    ...(id !== undefined ? { id } : {}),
  };
}

function occurrences(messages: Message[], text: string): number {
  return JSON.stringify(messages).split(text).length - 1;
}

describe("mergeResumedMessages", () => {
  test("keeps one steer when snapshot and transcript share its stable id", () => {
    const messages = mergeResumedMessages({
      baseMessages: [userMessage("Original directive."), userMessage("Shared steer.", "steer-1")],
      history: [
        userMessage("Original directive."),
        {
          role: "assistant",
          content: [{ type: "text", text: "Initial response." }],
        },
        userMessage("Shared steer.", "steer-1"),
      ],
      steers: [],
      prompt: "Resume prompt.",
    });

    expect(occurrences(messages, "Shared steer.")).toBe(1);
  });

  test("reconstructs a persisted steer with its stable queue id", () => {
    const records: SessionRecord[] = [
      {
        type: "user_message",
        ts: "2026-07-13T00:00:00.000Z",
        content: "Persisted steer.",
        queueId: "steer-persisted",
      },
    ];

    expect(sessionRecordsToMessages(records)).toEqual([
      userMessage("Persisted steer.", "steer-persisted"),
    ]);
  });

  test("preserves a snapshot-only steer that has not reached the transcript", () => {
    const messages = mergeResumedMessages({
      baseMessages: [
        userMessage("Original directive."),
        userMessage("Snapshot-only steer.", "steer-2"),
      ],
      history: [
        userMessage("Original directive."),
        {
          role: "assistant",
          content: [{ type: "text", text: "Initial response." }],
        },
      ],
      steers: [],
      prompt: "Resume prompt.",
    });

    expect(occurrences(messages, "Snapshot-only steer.")).toBe(1);
  });

  test("a context fork resumed keeps what its opening notice told it", () => {
    const parent: Message[] = [
      { ...userMessage("Parent prompt."), id: "submission-1" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Agent", input: {} }],
      },
    ];
    const directive: Message = {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "Delegated." },
        { type: "text", text: "Child directive." },
      ],
    };
    const live = [...parent, directive];
    const notice = announceAvailability(live, {
      tools: { builtin: ["WebFetch"], server: [] },
    });
    if (notice === null) throw new Error("the fork was told nothing");
    const records: SessionRecord[] = [
      { type: "user_message", ts: "2026-07-13T00:00:00.000Z", content: "Child directive." },
      availabilityNoticeRecord(notice),
      { type: "assistant_message", ts: "2026-07-13T00:00:01.000Z", content: "Working." },
    ];
    const resumed = mergeResumedMessages({
      baseMessages: [...parent, directive],
      history: sessionRecordsToMessages(records),
      steers: [],
      prompt: "Resume prompt.",
    });

    expect([...announcedAvailability(resumed).builtinTools.live]).toEqual(["WebFetch"]);
    expect(
      announceAvailability(resumed, { tools: { builtin: ["WebFetch"], server: [] } }),
    ).toBeNull();
    expect(occurrences(resumed, "Child directive.")).toBe(1);
  });

  test("skips baseMessages and initial-prompt stripping when resumed history is compacted", () => {
    const messages = mergeResumedMessages({
      baseMessages: [
        userMessage("Parent prompt that must not return."),
        userMessage("Child directive that was compacted away."),
      ],
      history: [
        userMessage("This session is being continued from a previous conversation. Summary text."),
        {
          role: "assistant",
          content: [{ type: "text", text: "Post-compact reply." }],
        },
      ],
      steers: [userMessage("Follow-up steer.")],
      prompt: "Resume prompt.",
      compacted: true,
    });

    expect(occurrences(messages, "Parent prompt that must not return.")).toBe(0);
    expect(occurrences(messages, "Child directive that was compacted away.")).toBe(0);
    expect(occurrences(messages, "Summary text.")).toBe(1);
    expect(occurrences(messages, "Post-compact reply.")).toBe(1);
    expect(occurrences(messages, "Follow-up steer.")).toBe(1);
    expect(occurrences(messages, "Resume prompt.")).toBe(1);
  });
});
