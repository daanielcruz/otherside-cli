import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearInboxes, enqueue } from "@/engine/agents/inbox.ts";
import { registerMainInbox } from "@/engine/agents/main-inbox.ts";
import { injectQueuedUserInput } from "@/engine/background/subagents/fork/queued-input.ts";
import type { SidechainRecord } from "@/engine/background/subagents/fork/types.ts";
import { clear as clearBackgroundTasks, startTask } from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { deliverNotificationRecords } from "@/engine/queue/runtime/turn/tool-dispatch.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { createGoalEventHandlers } from "@/engine/queue/turn/goal-events.ts";
import { loadSessionForResume, Session, sessionPathForCwd } from "@/engine/session/index.ts";
import { pendingWriteChainCount } from "@/engine/session/infra.ts";
import { lineToRecord, SessionChain, serializeRecord } from "@/engine/session/record/index.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

function withoutId(entry: TranscriptEntry): Omit<TranscriptEntry, "id"> {
  const { id: _id, ...rest } = entry;
  return rest;
}

// The delivery appends its record without waiting on it, as a turn does.
async function recordWritten(path: string): Promise<string> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const written = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (written.includes('"attachment"') && pendingWriteChainCount() === 0) return written;
    await Bun.sleep(2);
  }
  throw new Error("the delivery record was never written");
}

describe("agent message rows after resume", () => {
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "agent-message-rows-"));
  });

  afterEach(() => {
    clearInboxes();
    clearBackgroundTasks();
    emitQueue._resetForTests();
    removeScratch(base);
  });

  it("replays a message to the main conversation exactly as it painted live", async () => {
    const session = new Session("agent-message-rows-session", base);
    const close = registerMainInbox(session.id);
    let live: readonly TranscriptEntry[] = [];
    const handlers = createGoalEventHandlers({
      session,
      setTranscript: (value: TranscriptWrite) => {
        live = typeof value === "function" ? value(live) : value;
      },
      turnHadVisibleOutputRef: { current: false },
      settleLiveReply: async () => {},
    });
    const task = startTask({
      parentToolCallId: "call-1",
      agentName: "Generalist",
      agentId: "generalist",
      description: "Find the HTTP client",
    });
    enqueue("main", "Two callers found.\nBoth use the shared client.", "msg_prior", task.id);

    const drain = emitQueue.drainForBoundary("turn_start");
    const host = { deps: { session } } as unknown as TurnLoopHost;
    const kinds: string[] = [];
    for await (const event of deliverNotificationRecords(host, drain.notifications)) {
      kinds.push(event.kind);
      if (event.kind === "agent_message_delivered") await handlers.agent_message_delivered(event);
    }
    expect(kinds).toEqual(["agent_message_delivered"]);
    close();
    const written = await recordWritten(sessionPathForCwd(base, session.id));
    const { tailRecords } = await loadSessionForResume(session.id, base);
    const replayed = sessionRecordsToTranscript(tailRecords);

    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      kind: "agent_message",
      text: "Two callers found.\nBoth use the shared client.",
      agentMessage: {
        from: { kind: "agent", id: task.id, agentType: "generalist" },
        to: { kind: "main" },
        replyTo: "msg_prior",
      },
    });
    expect(replayed.map(withoutId)).toEqual(live.map(withoutId));
    // The attachment the model reads keeps exactly its fields; the addressing rides beside it.
    const line = JSON.parse(
      written.split("\n").find((candidate) => candidate.includes('"attachment"')) ?? "{}",
    );
    expect(Object.keys(line.attachment).sort()).toEqual(
      ["commandMode", "isMeta", "prompt", "type"].sort(),
    );
    expect(line.attachment.prompt).toBe(drain.notifications[0]?.text);
    expect(line._os.agentMessage).toEqual(live[0]?.agentMessage);
  });

  it("replays a message another conversation sent an agent, the agent reading the same text", () => {
    const records: SidechainRecord[] = [];
    const fork: Message[] = [];
    const addressing = {
      from: { kind: "main" as const },
      to: { kind: "agent" as const, id: "agent-1", agentType: "generalist" },
    };
    const text = "[From main]\nRun the suite.\nThen report.";
    injectQueuedUserInput({
      spec: {
        pendingUserInputDrainer: () => [
          { text, blocks: [{ type: "text", text }], agentMessage: addressing },
        ],
      } as never,
      fork: fork as never,
      ctx: { provider: "zai", model: "glm-test" } as never,
      appendSidechainRecord: (record) => records.push(record),
    });

    const written = serializeRecord(records[0]!, new SessionChain(), {
      sessionId: "s",
      cwd: base,
    });
    const reread = lineToRecord(written);
    const [entry] = sessionRecordsToTranscript(reread === null ? [] : [reread]);

    expect(JSON.parse(written).message.content).toEqual([{ type: "text", text }]);
    expect(JSON.stringify(fork)).toContain("The user sent a new message while you were working:");
    expect(JSON.stringify(fork)).toContain(JSON.stringify(text).slice(1, -1));
    expect(sessionRecordsToMessages(reread === null ? [] : [reread])).toEqual(fork);
    expect(entry).toMatchObject({
      kind: "agent_message",
      text: "Run the suite.\nThen report.",
      agentMessage: addressing,
    });
  });

  it("keeps text typed into an agent's view a user row", () => {
    const [entry] = sessionRecordsToTranscript([
      { type: "user_message", ts: "2026-01-01T00:00:00.000Z", content: "[From main]\nlooks off" },
    ]);
    expect(entry).toMatchObject({ kind: "user", text: "[From main]\nlooks off" });
  });
});
