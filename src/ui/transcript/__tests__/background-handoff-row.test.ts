import { describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DispatchEntry, settleDispatch } from "@/engine/queue/runtime/turn/dispatch-settle.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { appendRecord, loadSessionForResume, Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { AsyncStream } from "@/kernel/std/stream/async.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ToolResult, ToolResultMeta } from "@/kernel/std/types/message.ts";
import type { StateUpdate } from "@/kernel/std/types/state.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createAgentTranscriptHelpers } from "@/ui/app/agent-transcript.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { formatToolInput } from "@/ui/transcript/records/entry-builders.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import type { TranscriptEntry } from "@/ui/transcript/types.ts";

const WIDTH = 100;

function hostFor(session: Session): TurnLoopHost {
  return {
    cancelled: false,
    currentTurnId: null,
    activeAbortController: null,
    activeToolAbortControllers: new Set<AbortController>(),
    injections: makeQueue(),
    deps: { session, broker: {} as never, config: {} as never },
    compactState: {
      rapidRefillBreakerOpen: false,
      rapidRefillCount: 0,
      consecutiveCompactFailures: 0,
      turnsSinceLast: Number.POSITIVE_INFINITY,
      lastAutoCompactAttemptTurnId: null,
    },
    sessionAllowedToolPatterns: new Set<string>(),
    pendingUserInputDrainer: null,
    cancel: () => {},
  };
}

function freshSession(): Session {
  const cwd = mkdtempSync(join(tmpdir(), "background-handoff-"));
  return new Session(`background-handoff-${crypto.randomUUID()}`, cwd);
}

async function resumedRows(session: Session): Promise<string[][]> {
  await enqueueWrite(sessionPathForCwd(session.storageCwd, session.id), async () => {});
  const loaded = await loadSessionForResume(session.id, session.cwd);
  return renderedBoth(sessionRecordsToTranscript(loaded.records));
}

function renderedBoth(entries: readonly TranscriptEntry[]): string[][] {
  return (["compact", "detailed"] as const).map((presentation) =>
    renderSettledEntries(WIDTH, mapTranscriptEntries(entries), presentation).map(stripAnsi),
  );
}

/** The row the live view shows once the user moves the running call to the background. */
function liveBackgroundedRows(name: string, callId: string, input: unknown): string[][] {
  let rows: readonly TranscriptEntry[] = [
    { id: `t_${callId}`, kind: "tool", title: name, text: formatToolInput(input) },
  ];
  const helpers = createAgentTranscriptHelpers({
    setTranscript: (update: StateUpdate<readonly TranscriptEntry[]>) => {
      rows = typeof update === "function" ? update(rows) : update;
    },
    agentModelByCallIdRef: { current: new Map() },
  });
  helpers.setAgentBackgrounded(callId);
  return renderedBoth(rows);
}

/** Moves a running call to the background the way ctrl+b or a queued prompt does. */
async function moveToBackground(
  session: Session,
  name: "Bash" | "Agent",
  callId: string,
  input: unknown,
  handoff: ToolResult,
): Promise<void> {
  await appendRecord(session, {
    type: "tool_call",
    ts: nowIso(),
    call_id: callId,
    tool_name: name,
    args: input,
  });
  let resolveDispatch!: (result: ToolResult) => void;
  const dispatchPromise = new Promise<ToolResult>((resolve) => {
    resolveDispatch = resolve;
  });
  const entry: DispatchEntry = {
    call: { id: callId, name, input },
    queue: new AsyncStream<AgentEvent>(),
    abortController: new AbortController(),
    isAgentTool: name === "Agent",
    isBackgroundable: true,
    bgTaskId: undefined,
    flags: { backgrounded: true, dispatchDone: false, settled: false },
    backgroundPromise: Promise.resolve(),
    dispatchPromise,
    outcome: Promise.resolve({ kind: "failed", error: null }),
  };
  const settling = settleDispatch(hostFor(session), entry, () => false);
  setTimeout(() => resolveDispatch(handoff), 0);
  expect((await settling).kind).toBe("backgrounded");
  await dispatchPromise;
}

describe("a call moved to the background", () => {
  it("a Bash call shows the same hint after a resume as it did live", async () => {
    const session = freshSession();
    const input = { command: "sleep 100", description: "Wait" };
    await moveToBackground(session, "Bash", "call-bash", input, {
      tool_use_id: "call-bash",
      content: "running",
      meta: { kind: "bash", status: "background", shell_id: "shell-1" },
    });

    const resumed = await resumedRows(session);

    expect(resumed).toEqual(liveBackgroundedRows("Bash", "call-bash", input));
    expect(resumed.flat().join("\n")).toContain("Running in the background (↓ to manage)");
    expect(resumed.flat().join("\n")).not.toContain("moved to background");
  });

  it("an Agent call shows the same hint after a resume as it did live", async () => {
    const session = freshSession();
    const input = { description: "Map the repo", subagent_type: "Explore", prompt: "look" };
    await moveToBackground(session, "Agent", "call-agent", input, {
      tool_use_id: "call-agent",
      content: "done",
    });

    const resumed = await resumedRows(session);

    expect(resumed).toEqual(liveBackgroundedRows("Agent", "call-agent", input));
    expect(resumed.flat().join("\n")).toContain("Backgrounded agent (↓ to manage)");
    expect(resumed.flat().join("\n")).not.toContain("Async agent launched");
  });

  it("an MCP call moved to the background shows the same hint after a resume as it did live", async () => {
    const session = freshSession();
    const meta: ToolResultMeta = { kind: "mcp_background", task_id: "task-1" };
    const handoffText = "MCP tool is still running and was moved to the background.";
    await appendRecord(session, {
      type: "tool_call",
      ts: nowIso(),
      call_id: "call-mcp",
      tool_name: "mcp__slow__wait",
      args: {},
    });
    await appendRecord(session, {
      type: "tool_result",
      ts: nowIso(),
      call_id: "call-mcp",
      result: handoffText,
      is_error: false,
      meta,
    });
    const live: TranscriptEntry = {
      id: "r_call-mcp",
      kind: "tool",
      title: "mcp__slow__wait",
      text: handoffText,
      isError: false,
      input: "{}",
      resultMeta: meta,
    };

    const resumed = await resumedRows(session);

    expect(resumed).toEqual(renderedBoth([live]));
    expect(resumed.flat().join("\n")).toContain("Running in the background (↓ to manage)");
    expect(resumed.flat().join("\n")).not.toContain(handoffText);
  });
});
