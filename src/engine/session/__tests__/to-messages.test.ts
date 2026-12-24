import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { translateRequestCodex } from "@/engine/providers/codex/translate.ts";
import {
  announceAvailability,
  availabilityNoticeRecord,
} from "@/engine/session/availability/delivery.ts";
import {
  lineToRecords,
  SessionChain,
  type SessionRecord,
  serializeRecord,
} from "@/engine/session/record/index.ts";
import { nestedInstructionsReminder } from "@/harness/reminders/nested-instructions.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { sessionRecordsToMessages } from "../transcript/to-messages.ts";

describe("conversation-order replay", () => {
  for (const submission of [false, true]) {
    for (const scenario of ["tool-only", "text-rounds", "tool-only-rounds"]) {
      it(`keeps pending user blocks before ${scenario} with submission ${submission}`, () => {
        const ts = "2026-01-01T00:00:00.000Z";
        const id = submission ? "input-identity" : undefined;
        const messages: Message[] = [
          { role: "user", content: [{ type: "text", text: "inspect" }], ...(id ? { id } : {}) },
        ];
        const records: SessionRecord[] = [
          { type: "user_message", ts, content: "inspect", ...(id ? { submissionId: id } : {}) },
        ];
        const notice = announceAvailability(messages, {
          tools: { builtin: ["WebFetch"], server: [] },
        });
        if (!notice) throw new Error("Missing initial notice");
        records.push(availabilityNoticeRecord(notice));
        const rounds = scenario === "tool-only" ? 1 : 2;
        for (let round = 0; round < rounds; round++) {
          const text = scenario === "text-rounds" ? `Round ${round + 1}` : "";
          const call: ContentBlock = {
            type: "tool_use",
            id: `read-${round}`,
            name: "Read",
            input: { file_path: "fixture.txt" },
          };
          const result: ContentBlock = {
            type: "tool_result",
            tool_use_id: `read-${round}`,
            content: `Result ${round + 1}`,
          };
          records.push({
            type: "assistant_message",
            ts,
            content: text,
            ...(text ? { textRuns: [{ text, phase: "commentary" }] } : {}),
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              thought_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              request_count: 1,
            },
          });
          records.push({
            type: "tool_call",
            ts,
            call_id: `read-${round}`,
            tool_name: "Read",
            args: { file_path: "fixture.txt" },
          });
          records.push({
            type: "tool_result",
            ts,
            call_id: `read-${round}`,
            result: `Result ${round + 1}`,
            is_error: false,
          });
          messages.push({
            role: "assistant",
            content: [
              ...(text ? [{ type: "text" as const, text, phase: "commentary" as const }] : []),
              call,
            ],
          });
          messages.push({ role: "user", content: [result] });
        }
        records.push({ type: "assistant_message", ts, content: "Finished" });
        messages.push({ role: "assistant", content: [{ type: "text", text: "Finished" }] });
        const shape = (entries: Message[]) =>
          entries.map((message) => ({
            role: message.role,
            content: message.content,
            ...(message.id ? { id: message.id } : {}),
          }));
        expect(shape(sessionRecordsToMessages(records))).toEqual(shape(messages));
      });
    }
  }
});

describe("sessionRecordsToMessages with content_replacement", () => {
  it("replaces raw tool_result content with replacement sentinel when present", () => {
    const records: SessionRecord[] = [
      {
        type: "tool_call",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        tool_name: "Read",
        args: { path: "foo.txt" },
      },
      {
        type: "tool_result",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        result: "original raw tool result content",
        is_error: false,
      },
      {
        type: "content_replacement",
        ts: "2026-06-23T00:00:00.000Z",
        kind: "tool-result",
        toolUseId: "call-1",
        replacement: "replaced content sentinel",
      },
    ];

    const messages = sessionRecordsToMessages(records);

    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("assistant");
    expect(messages[0]?.content[0]).toEqual({
      type: "tool_use",
      id: "call-1",
      name: "Read",
      input: { path: "foo.txt" },
    });

    expect(messages[1]?.role).toBe("user");
    expect(messages[1]?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call-1",
      content: "replaced content sentinel",
    });
  });

  it("retains raw tool_result content if content_replacement is absent", () => {
    const records: SessionRecord[] = [
      {
        type: "tool_call",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        tool_name: "Read",
        args: { path: "foo.txt" },
      },
      {
        type: "tool_result",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        result: "original raw tool result content",
        is_error: false,
      },
    ];

    const messages = sessionRecordsToMessages(records);

    expect(messages).toHaveLength(2);
    expect(messages[1]?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call-1",
      content: "original raw tool result content",
    });
  });
});

function notificationAttachment(prompt: string): SessionRecord {
  return {
    type: "attachment",
    ts: "2026-06-23T00:00:00.000Z",
    attachment: { type: "queued_command", prompt, commandMode: "task-notification" },
  };
}

describe("sessionRecordsToMessages task-notification folding", () => {
  it("folds a notification into the trailing string tool_result, not a sibling block", () => {
    const records: SessionRecord[] = [
      {
        type: "tool_call",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        tool_name: "Bash",
        args: { command: "echo hi" },
      },
      {
        type: "tool_result",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        result: "hi",
        is_error: false,
      },
      notificationAttachment('<task-notification>done "ok"</task-notification>'),
    ];

    const messages = sessionRecordsToMessages(records);
    const userContent = messages[messages.length - 1]?.content;
    expect(userContent).toHaveLength(1);
    const block = userContent?.[0];
    expect(block?.type).toBe("tool_result");
    const content = block?.type === "tool_result" ? block.content : "";
    expect(typeof content).toBe("string");
    expect(content).toContain("hi\n\n<system-reminder>");
    // Quotes ride raw — no &quot; HTML-escaping.
    expect(content).toContain('done "ok"');
    expect(content).not.toContain("&quot;");
  });

  it("emits a standalone text block when no tool_result precedes the notification", () => {
    const records: SessionRecord[] = [
      {
        type: "assistant_message",
        ts: "2026-06-23T00:00:00.000Z",
        content: "working",
      },
      notificationAttachment("<task-notification>bg done</task-notification>"),
    ];

    const messages = sessionRecordsToMessages(records);
    const last = messages[messages.length - 1];
    expect(last?.role).toBe("user");
    expect(last?.content).toHaveLength(1);
    expect(last?.content[0]?.type).toBe("text");
  });
});

describe("sessionRecordsToMessages compaction_mark boundary check", () => {
  it("a compaction_mark with summary_ref: '' does NOT wipe prior messages and does NOT inject a summary user message", () => {
    const records: SessionRecord[] = [
      {
        type: "user_message",
        ts: "2026-06-23T00:00:00.000Z",
        content: "hello",
      },
      {
        type: "compaction_mark",
        ts: "2026-06-23T00:00:01.000Z",
        summary_ref: "",
        trigger: "auto_failure",
        error: "Some error",
      },
    ];

    const messages = sessionRecordsToMessages(records);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content[0]).toEqual({
      type: "text",
      text: "hello",
    });
  });

  it("a compaction_mark with a real summary_ref still does (existing behavior preserved)", () => {
    const records: SessionRecord[] = [
      {
        type: "user_message",
        ts: "2026-06-23T00:00:00.000Z",
        content: "hello",
      },
      {
        type: "compaction_mark",
        ts: "2026-06-23T00:00:01.000Z",
        summary_ref: "ref-123",
        trigger: "auto",
      },
    ];

    const messages = sessionRecordsToMessages(records);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    const block = messages[0]?.content[0];
    expect(block?.type).toBe("text");
    const text = block?.type === "text" ? block.text : "";
    expect(text).toContain("ref-123");
  });

  it("loads spilled compaction summary text from a pointer", () => {
    const dir = mkdtempSync(join(tmpdir(), "otherside-summary-ref-test-"));
    try {
      const filepath = join(dir, "summary.txt");
      writeFileSync(filepath, "spilled summary text", "utf8");
      const records: SessionRecord[] = [
        {
          type: "compaction_mark",
          ts: "2026-06-23T00:00:01.000Z",
          summary_ref: {
            kind: "spilled_compaction_summary",
            filepath,
            originalSize: 20,
          },
          trigger: "auto",
        },
      ];

      const messages = sessionRecordsToMessages(records);
      const block = messages[0]?.content[0];
      const text = block?.type === "text" ? block.text : "";
      expect(text).toContain("spilled summary text");
    } finally {
      removeScratch(dir);
    }
  });

  it("does not throw when a spilled compaction summary is missing", () => {
    const records: SessionRecord[] = [
      {
        type: "compaction_mark",
        ts: "2026-06-23T00:00:01.000Z",
        summary_ref: {
          kind: "spilled_compaction_summary",
          filepath: join(tmpdir(), "missing-otherside-summary.txt"),
          originalSize: 20,
        },
        trigger: "auto",
      },
    ];

    expect(() => sessionRecordsToMessages(records)).not.toThrow();
  });

  it("round-trips multi-phase assistant textRuns through serializeRecord -> lineToRecords -> sessionRecordsToMessages -> translateRequestCodex", () => {
    const chain = new SessionChain();
    const stamp = { sessionId: "phase-session", cwd: "/workspace", version: "test" };
    const record: SessionRecord = {
      type: "assistant_message",
      ts: "2026-06-23T00:00:02.000Z",
      content: "Let me check.\nDone!",
      textRuns: [
        { text: "Let me check.\n", phase: "commentary" },
        { text: "Done!", phase: "final_answer" },
      ],
      provider: "codex",
      model: "gpt-6.1-terra",
    };

    const line = serializeRecord(record, chain, stamp);
    expect(line.match(/Let me check\./g)).toHaveLength(1);
    expect(JSON.parse(line)._os).not.toHaveProperty("textRuns");
    const decoded = lineToRecords(line);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.type).toBe("assistant_message");
    if (decoded[0]?.type === "assistant_message") {
      expect(decoded[0].content).toBe("Let me check.\nDone!");
      expect(decoded[0].textRuns).toEqual([
        { text: "Let me check.\n", phase: "commentary" },
        { text: "Done!", phase: "final_answer" },
      ]);
    }

    const messages = sessionRecordsToMessages(decoded);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "Let me check.\n", phase: "commentary" },
      { type: "text", text: "Done!", phase: "final_answer" },
    ]);

    const ctx = {
      provider: "codex",
      model: "gpt-6.1-terra",
      sessionId: "phase-session",
      cwd: "/workspace",
      effort: "high",
      permissionMode: "default",
    } as unknown as RequestContext;
    const codexReq = translateRequestCodex(ctx, messages, []) as {
      input: Array<Record<string, unknown>>;
    };
    const assistantItems = codexReq.input.filter(
      (item) => item.type === "message" && item.role === "assistant",
    );
    expect(assistantItems).toEqual([
      {
        type: "message",
        id: expect.stringMatching(/^msg_/),
        role: "assistant",
        content: [{ type: "output_text", text: "Let me check.\n" }],
        phase: "commentary",
      },
      {
        type: "message",
        id: expect.stringMatching(/^msg_/),
        role: "assistant",
        content: [{ type: "output_text", text: "Done!" }],
        phase: "final_answer",
      },
    ]);
  });
});

describe("sessionRecordsToMessages with an instruction file a Read pulled in", () => {
  it("hands the content back right after that turn's results", () => {
    const path = "/workspace/app/AGENTS.md";
    const records: SessionRecord[] = [
      {
        type: "tool_call",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        tool_name: "Read",
        args: { file_path: "/workspace/app/one.ts" },
      },
      {
        type: "tool_result",
        ts: "2026-06-23T00:00:00.000Z",
        call_id: "call-1",
        result: "file body",
        is_error: false,
      },
      {
        type: "attachment",
        ts: "2026-06-23T00:00:00.000Z",
        attachment: {
          type: "instructions_loaded",
          path,
          displayPath: "app/AGENTS.md",
          content: "app rules",
        },
      },
    ];

    const messages = sessionRecordsToMessages(records);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.content).toEqual([
      { type: "tool_result", tool_use_id: "call-1", content: "file body" },
      { type: "text", text: nestedInstructionsReminder(path, "app rules") },
    ]);
  });
});
