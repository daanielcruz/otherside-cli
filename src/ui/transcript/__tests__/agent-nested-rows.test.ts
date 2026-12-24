import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendAction,
  clear as clearBackgroundTasks,
  completeTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { lineToRecord, SessionChain, serializeRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createAgentTranscriptHelpers } from "@/ui/app/agent-transcript.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import {
  freezeAgentTaskProjection,
  mapTranscriptEntries,
} from "@/ui/transcript/string-view-store.ts";

const COMMAND = ["for step in 1 2 3; do", '  echo "probe $step"', "  sleep 1", "done"].join("\n");

const broker: BrokerHandle = {
  read: () => ({
    provider: "zai",
    model: "glm-5.3",
    effort: "high",
    fastMode: false,
    permissionMode: "yolo",
    multiProvider: false,
  }),
  dispatch: () => {},
};

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "agent-nested-rows-"));
});

afterEach(() => {
  clearBackgroundTasks();
  removeScratch(base);
});

/** A sync agent's whole run through the turn observer, its row updates batched as they are live. */
async function runAgent(session: Session): Promise<readonly TranscriptEntry[]> {
  let transcript: readonly TranscriptEntry[] = [];
  const transcriptBatch = makeMacrotaskBatch();
  const setTranscript = (value: TranscriptWrite): void => {
    transcriptBatch.enqueue(() => {
      transcript = typeof value === "function" ? value(transcript) : value;
    });
  };
  const helpers = createAgentTranscriptHelpers({
    setTranscript,
    agentModelByCallIdRef: { current: new Map() },
  });
  const { observer } = makeTuiTurnObserver(
    makeTuiObserverDeps(
      { session, broker, turnState: broker.read() },
      {
        setTranscript,
        getTranscriptEntries: () => transcript,
        transcriptBatch,
        setAgentNested: helpers.setAgentNested,
        agentBlockText: helpers.agentBlockText,
      },
    ),
  );
  const input = { description: "Probe the endpoint", prompt: "probe", subagent_type: "generalist" };
  await observer.tool_dispatch_start?.({
    kind: "tool_dispatch_start",
    id: "c1",
    name: "Agent",
    input,
  });
  for (const [toolCallId, toolName, args] of [
    ["n1", "Read", { file_path: "/workspace/src/client.ts", offset: 10, limit: 5 }],
    ["n2", "Bash", { command: COMMAND, description: "Probe" }],
  ] as const) {
    observer.fork_tool_dispatch_start?.({
      kind: "fork_tool_dispatch_start",
      forkId: "f1",
      parentToolCallId: "c1",
      toolCallId,
      toolName,
      input: args,
    });
    observer.fork_tool_dispatch_complete?.({
      kind: "fork_tool_dispatch_complete",
      forkId: "f1",
      parentToolCallId: "c1",
      toolCallId,
      toolName,
      content: "ok",
      isError: false,
    });
  }
  await observer.tool_dispatch_complete?.({
    kind: "tool_dispatch_complete",
    id: "c1",
    name: "Agent",
    content: "Probe report.",
    isError: false,
  });
  transcriptBatch.flushNow();
  return transcript;
}

function detailedRows(entries: readonly TranscriptEntry[], width: number): string[] {
  return renderSettledEntries(width, mapTranscriptEntries(entries), "detailed").map(stripAnsi);
}

describe("an agent's calls after it ends", () => {
  it("list in full in the detailed reading, live and after a resume", async () => {
    const session = new Session("agent-nested-rows", base);
    const live = await runAgent(session);
    const row = live.find((entry) => entry.id === "r_c1");
    expect(row?.nested).toEqual([
      {
        toolName: "Read",
        args: { file_path: "/workspace/src/client.ts", offset: 10, limit: 5 },
        running: false,
      },
      { toolName: "Bash", args: { command: COMMAND, description: "Probe" }, running: false },
    ]);

    expect(session.records.find((record) => record.type === "tool_result")).toMatchObject({
      nestedCalls: [
        { toolName: "Read", args: { file_path: "/workspace/src/client.ts", offset: 10, limit: 5 } },
        { toolName: "Bash", args: { command: COMMAND, description: "Probe" } },
      ],
    });

    const persisted = session.records.filter((record) => record.type !== "tool_call");
    const reread = persisted.flatMap((record) => {
      const line = serializeRecord(record, new SessionChain(), {
        sessionId: session.id,
        cwd: base,
      });
      const parsed = lineToRecord(line);
      return parsed === null ? [] : [parsed];
    });
    const replayed = sessionRecordsToTranscript([
      ...session.records.filter((record) => record.type === "tool_call"),
      ...reread,
    ]);

    for (const width of [120, 72]) {
      const rows = detailedRows(live, width);
      expect(rows.join("\n")).toContain(
        '    Bash(for step in 1 2 3; do\n          echo "probe $step"',
      );
      expect(rows.join("\n")).toContain("        done)");
      expect(rows.join("\n")).toContain("lines 10-14");
      expect(detailedRows(replayed, width)).toEqual(rows);
    }
  });

  it("keep the row's own calls over the task's summary of them", () => {
    const task = startTask({
      parentToolCallId: "c2",
      agentName: "Generalist",
      agentId: "generalist",
    });
    for (const id of ["a1", "a2", "a3"]) {
      appendAction(task.id, { id, toolName: "Bash", argsLabel: "summary", running: false, ts: 0 });
    }
    completeTask(task.id, { content: "done", isError: false });
    const own = [{ toolName: "Bash", args: { command: COMMAND }, running: false }];
    const [kept] = freezeAgentTaskProjection([
      { id: "r_c2", kind: "tool", title: "Agent", text: "{}", nested: own },
    ]);
    const [filled] = freezeAgentTaskProjection([
      { id: "r_c2", kind: "tool", title: "Agent", text: "{}" },
    ]);

    expect(kept?.nested).toEqual(own);
    expect(filled?.nested).toHaveLength(3);
  });
});
