import { describe, expect, it } from "bun:test";
import { splitPreservedTail } from "@/engine/queue/runtime/compact/support.ts";
import { groupByApiRound, trimHeadGroupsByCount } from "@/engine/session/compact/grouping.ts";
import {
  nextPeelAdvance,
  peelAdvanceForGap,
  scrubCarriedAssistantUsage,
} from "@/engine/session/compact/peel.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { Message } from "@/kernel/std/types/message.ts";

describe("reactive compact peel", () => {
  it("uses one group when the provider does not report a token gap", () => {
    expect(nextPeelAdvance(undefined, [10, 20, 30], 3)).toBe(1);
  });

  it("accumulates full-list group tokens backward from the summary boundary", () => {
    const groupTokens = [500, 1, 1000, 7, 90];
    expect(peelAdvanceForGap(groupTokens, 4, 7)).toBe(1);
    expect(peelAdvanceForGap(groupTokens, 4, 8)).toBe(2);
  });

  it("treats zero and negative gaps as a one-group advance", () => {
    expect(peelAdvanceForGap([10, 20, 30, 40], 4, 0)).toBe(1);
    expect(peelAdvanceForGap([10, 20, 30, 40], 4, -1)).toBe(1);
  });

  it("halves when the gap would leave at most one summary group", () => {
    expect(peelAdvanceForGap([10, 20, 30, 40], 4, 70)).toBe(2);
    expect(peelAdvanceForGap([10, 20, 30, 40], 4, 71)).toBe(2);
    expect(peelAdvanceForGap([10, 20, 30, 40], 4, 1_000_000)).toBe(2);
    expect(peelAdvanceForGap([], 0, 1)).toBe(1);
    expect(peelAdvanceForGap([10], 1, 1)).toBe(1);
    expect(peelAdvanceForGap([10, 20], 2, 1)).toBe(1);
  });
});

describe("carried assistant usage", () => {
  it("returns messages without assistant usage by identity", () => {
    const assistant: Message = {
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
    };
    const user = {
      role: "user",
      content: [{ type: "text", text: "question" }],
      usage: {
        inputTokens: 1,
        outputTokens: 2,
        thoughtTokens: 3,
        cacheCreationInputTokens: 4,
        cacheReadInputTokens: 5,
      },
    } as Message;
    expect(scrubCarriedAssistantUsage(assistant)).toBe(assistant);
    expect(scrubCarriedAssistantUsage(user)).toBe(user);
  });

  it("clones assistant usage and zeroes exactly the accounting counters", () => {
    const usage = {
      inputTokens: 10,
      outputTokens: 20,
      thoughtTokens: 30,
      cacheCreationInputTokens: 40,
      cacheReadInputTokens: 50,
      retainedUsageField: 60,
    };
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
      usage,
      retainedMessageField: { stable: true },
    } as Message & {
      retainedMessageField: { stable: boolean };
      usage: Message["usage"] & { retainedUsageField: number };
    };

    const scrubbed = scrubCarriedAssistantUsage(message) as typeof message;
    expect(scrubbed).not.toBe(message);
    expect(scrubbed.usage).not.toBe(usage);
    expect(scrubbed).toEqual({
      ...message,
      usage: {
        ...usage,
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      },
    });
    expect(message.usage).toBe(usage);
    expect(message.usage.inputTokens).toBe(10);
  });

  it("invalidates an active-context snapshot without mutating the original message", () => {
    const message: Message = {
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
      usage: {
        inputTokens: 190_000,
        outputTokens: 10_000,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        contextTokens: 50_000,
      },
    };
    expect(scrubCarriedAssistantUsage(message).usage).not.toHaveProperty("contextTokens");
    expect(message.usage?.contextTokens).toBe(50_000);
    expect(message.usage?.inputTokens).toBe(190_000);
  });

  it("adds the complete zero shape to partial assistant usage", () => {
    const message = {
      role: "assistant",
      content: [],
      usage: { inputTokens: 8, outputTokens: 9 },
    } as unknown as Message;
    expect(scrubCarriedAssistantUsage(message).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    });
  });
});

describe("groupByApiRound", () => {
  it("starts a new group for each id-less assistant message without mutating messages", () => {
    const records: SessionRecord[] = [
      { type: "user_message", ts: "2026-01-01T00:00:00Z", uuid: "u1", content: "first prompt" },
      {
        type: "assistant_message",
        ts: "2026-01-01T00:00:01Z",
        uuid: "a1",
        content: "first reply",
      },
      {
        type: "tool_call",
        ts: "2026-01-01T00:00:02Z",
        uuid: "tc1",
        call_id: "call-1",
        tool_name: "Read",
        args: { file_path: "/workspace/file.txt" },
      },
      {
        type: "tool_result",
        ts: "2026-01-01T00:00:03Z",
        uuid: "tr1",
        call_id: "call-1",
        result: "file contents",
        is_error: false,
      },
      {
        type: "assistant_message",
        ts: "2026-01-01T00:00:04Z",
        uuid: "a2",
        content: "second reply",
      },
    ];
    const messages = sessionRecordsToMessages(records);
    const snapshot = structuredClone(messages);
    const groups = groupByApiRound(messages);

    expect(messages).toEqual(snapshot);
    expect(messages.every((m) => m.id === undefined)).toBe(true);
    expect(groups).toHaveLength(3);
    expect(groups[0]?.map((m) => m.role)).toEqual(["user"]);
    expect(groups[1]?.map((m) => m.role)).toEqual(["assistant", "user"]);
    expect(groups[2]?.map((m) => m.role)).toEqual(["assistant"]);
  });

  it("keeps assistant fragments with the same id in one group and splits distinct ids", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "prompt" }] },
      { id: "round-1", role: "assistant", content: [{ type: "text", text: "part 1" }] },
      {
        id: "round-1",
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "ls" } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }],
      },
      { id: "round-2", role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const groups = groupByApiRound(messages);
    expect(groups).toHaveLength(3);
    expect(groups[1]).toEqual([messages[1]!, messages[2]!, messages[3]!]);
    expect(groups[2]).toEqual([messages[4]!]);
  });

  it("allows trimHeadGroupsByCount and splitPreservedTail to peel resumed id-less rounds", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "turn 1" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/a" } }],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "res 1" }] },
      { role: "assistant", content: [{ type: "text", text: "turn 2 answer" }] },
    ];
    const trimmed = trimHeadGroupsByCount(messages, 2);
    expect(trimmed.droppedGroups).toBe(2);
    expect(trimmed.messages).toEqual([messages[3]!]);

    const split = splitPreservedTail(messages, 1);
    expect(split.toSummarize).toEqual(messages.slice(0, 3));
    expect(split.preservedTail).toEqual([messages[3]!]);
  });
});
