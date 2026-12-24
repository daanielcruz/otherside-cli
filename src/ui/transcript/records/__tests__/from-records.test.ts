import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERRUPT_MESSAGE } from "@/engine/queue/runtime/interruption-text.ts";
import {
  appendRecord,
  goalSetMarker,
  loadSessionForResume,
  persistLocalCommand,
  Session,
  type SessionRecord,
} from "@/engine/session/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { voiceChatLineRecord } from "@/engine/voice/voice-chat-lines.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";

const TS = "2026-01-01T00:00:00.000Z";
const WIDTH = 80;

function assistantRecord(content: string): SessionRecord {
  return { type: "assistant_message", ts: TS, content };
}

function userRecord(content: string, isMeta = false): SessionRecord {
  return { type: "user_message", ts: TS, content, ...(isMeta ? { isMeta: true } : {}) };
}

it("draws no row for a tool call the software made for the model alone", () => {
  const rows = sessionRecordsToTranscript([
    userRecord("spoken request"),
    {
      type: "tool_call",
      ts: TS,
      call_id: "voicecallrecord_1",
      tool_name: "VoiceCallRecord",
      args: {},
      isMeta: true,
      modelOnly: true,
    },
    {
      type: "tool_result",
      ts: TS,
      call_id: "voicecallrecord_1",
      result: "talk of the call",
      is_error: false,
      isMeta: true,
      modelOnly: true,
    },
    assistantRecord("done"),
  ]);
  expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
});

it("draws no row for the records of the lines a voice call kept", () => {
  const lines = [
    voiceChatLineRecord("call-a", "Placeholder", {
      speaker: "user",
      text: "Which port does it use?",
      at: TS,
    }),
    voiceChatLineRecord("call-a", "Placeholder", {
      speaker: "model",
      text: "Port eight thousand",
      at: TS,
      interrupted: true,
    }),
  ];
  expect(sessionRecordsToTranscript(lines)).toEqual([]);
});

function renderReplay(records: SessionRecord[]): string[] {
  return renderSettledEntries(
    WIDTH,
    mapTranscriptEntries(sessionRecordsToTranscript(records)),
    "compact",
  );
}

describe("sessionRecordsToTranscript — interruption marker", () => {
  it("replays the cancel marker as the system entry the live view pushed", () => {
    const entries = sessionRecordsToTranscript([
      assistantRecord("partial answer"),
      userRecord(INTERRUPT_MESSAGE, true),
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual(["assistant", "system"]);
    expect(entries[1]?.text).toBe(INTERRUPT_MESSAGE);
  });

  it("hugs the block it cut short instead of opening its own", () => {
    const lines = renderReplay([
      assistantRecord("partial answer"),
      userRecord(INTERRUPT_MESSAGE, true),
    ]);

    // One blank opens the assistant block; the interruption row follows it directly.
    expect(lines.filter((line) => line === "")).toHaveLength(1);
    expect(lines[0]).toBe("");
    expect(lines.at(-1)).toContain("Interrupted");
    expect(lines.at(-2)).toContain("partial answer");
  });

  it("still opens a block for an ordinary user turn", () => {
    const lines = renderReplay([assistantRecord("partial answer"), userRecord("carry on")]);

    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });
});

describe("sessionRecordsToTranscript — replayed reasoning", () => {
  const withThinking: SessionRecord = {
    type: "assistant_message",
    ts: TS,
    content: "the answer",
    thinking: "replayed reasoning",
  };

  it("carries replayed thinking as detail-only by default", () => {
    const entries = sessionRecordsToTranscript([withThinking]);
    expect(entries.map((entry) => entry.kind)).toEqual(["thinking", "assistant"]);
    expect(entries[0]?.detailOnly).toBe(true);

    const prompt = renderReplay([withThinking]).join("\n");
    expect(prompt).not.toContain("replayed reasoning");
    const detailed = renderSettledEntries(
      WIDTH,
      mapTranscriptEntries(sessionRecordsToTranscript([withThinking])),
      "detailed",
    ).join("\n");
    expect(detailed).toContain("replayed reasoning");
  });

  it("keeps thinking first-class when the projection asks for it", () => {
    const entries = sessionRecordsToTranscript([withThinking], { includeThinking: true });
    expect(entries[0]?.kind).toBe("thinking");
    expect(entries[0]?.detailOnly).toBeUndefined();
  });
});

describe("sessionRecordsToTranscript — /loop ticks", () => {
  function tickRecord(ts: string, quiet?: { streak: number; since: string }): SessionRecord {
    return {
      type: "attachment",
      ts,
      attachment: {
        type: "loop_tick",
        prompt: "check the deploy",
        ...(quiet ? { quietStreak: quiet.streak, quietSince: quiet.since } : {}),
      },
    };
  }

  it("folds quiet ticks into the tick that follows them, as the live view did", () => {
    const first = "2026-09-25T10:01:00.000Z";
    const entries = sessionRecordsToTranscript([
      userRecord("/loop check the deploy"),
      assistantRecord("loop started"),
      tickRecord(first),
      assistantRecord("nothing new"),
      tickRecord("2026-09-25T10:02:00.000Z", { streak: 1, since: first }),
      assistantRecord("still nothing"),
      tickRecord("2026-09-25T10:03:00.000Z", { streak: 2, since: first }),
      assistantRecord("the deploy finished"),
    ]);

    expect(entries.map((entry) => entry.text)).toEqual([
      "/loop check the deploy",
      "loop started",
      expect.stringMatching(/^Resuming \/loop wakeup \(.+\) · 2 no-op ticks since /),
      "the deploy finished",
    ]);
    expect(entries[2]?.loopTick).toBe(true);
  });

  it("keeps every tick that did not fold", () => {
    const entries = sessionRecordsToTranscript([
      tickRecord("2026-09-25T10:01:00.000Z"),
      assistantRecord("deploy started"),
      tickRecord("2026-09-25T10:02:00.000Z"),
      assistantRecord("deploy finished"),
    ]);
    expect(entries.filter((entry) => entry.loopTick === true)).toHaveLength(2);
    expect(entries).toHaveLength(4);
  });
});

describe("sessionRecordsToTranscript — local command replay", () => {
  let base: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "local-cmd-replay-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(base);
  });

  it("replays persisted /goal (and compact local commands) as muted compact_done after disk reload", async () => {
    const session = new Session("goal-replay-session", base);
    await appendRecord(session, {
      type: "attachment",
      ts: TS,
      attachment: goalSetMarker("all tests pass"),
    });
    await persistLocalCommand({
      session,
      commandName: "goal",
      args: "all tests pass",
      stdout: "Goal set: all tests pass",
      provider: "anthropic",
      model: "claude-sonnet-5",
      permissionMode: "default",
    });
    await persistLocalCommand({
      session,
      commandName: "effort",
      args: "high",
      stdout: "Set effort level to high",
    });

    const loaded = await loadSessionForResume(session.id, base);
    const metaRecords = loaded.records.filter(
      (r) => r.type === "user_message" && r.isMeta === true,
    );
    expect(metaRecords).toHaveLength(6);

    const entries = sessionRecordsToTranscript(loaded.tailRecords);
    expect(entries).toEqual([
      {
        id: "rec_3",
        kind: "compact_done",
        text: "Goal set: all tests pass",
        muted: true,
      },
      {
        id: "rec_6",
        kind: "compact_done",
        text: "Set effort level to high",
        muted: true,
      },
    ]);
  });

  it("preserves the model-facing command content through reload and display projection", async () => {
    const session = new Session("command-content-session", base);
    await persistLocalCommand({
      session,
      commandName: "goal",
      args: "validate the result",
      stdout: "Goal set: validate the result",
    });
    const originalBlocks = session.messages.flatMap((message) => message.content);
    const loaded = await loadSessionForResume(session.id, base);
    const recordsBeforeProjection = structuredClone(loaded.tailRecords);
    const messagesBeforeProjection = sessionRecordsToMessages(loaded.tailRecords);

    expect(messagesBeforeProjection.flatMap((message) => message.content)).toEqual(originalBlocks);
    sessionRecordsToTranscript(loaded.tailRecords);
    expect(loaded.tailRecords).toEqual(recordsBeforeProjection);
    expect(sessionRecordsToMessages(loaded.tailRecords)).toEqual(messagesBeforeProjection);
  });

  it("never hides non-meta user messages that contain literal /goal or only command tags", () => {
    const entries = sessionRecordsToTranscript([
      userRecord("/goal all tests pass", false),
      userRecord(
        "<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n            <command-args>all tests pass</command-args>",
        false,
      ),
      userRecord("<local-command-stdout>Goal set: all tests pass</local-command-stdout>", false),
    ]);

    expect(entries.map((e) => ({ kind: e.kind, text: e.text }))).toEqual([
      { kind: "user", text: "/goal all tests pass" },
      {
        kind: "user",
        text: "<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n            <command-args>all tests pass</command-args>",
      },
      {
        kind: "user",
        text: "<local-command-stdout>Goal set: all tests pass</local-command-stdout>",
      },
    ]);
  });

  it("does not treat tags embedded inside pasted content or unknown commands as compact_done", () => {
    const entries = sessionRecordsToTranscript([
      userRecord(
        "Pasted log:\n<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>x</command-args>",
        true,
      ),
      userRecord("Output:\n<local-command-stdout>Goal set: x</local-command-stdout>", true),
      userRecord(
        "<command-name>/unknown</command-name>\n            <command-message>unknown</command-message>\n            <command-args>arg</command-args>",
        true,
      ),
      userRecord("<local-command-stdout>Unknown output</local-command-stdout>", true),
    ]);

    expect(entries.some((e) => e.kind === "compact_done")).toBe(false);
    expect(entries.find((e) => e.text === "/unknown arg")?.kind).toBe("user");
  });
});
