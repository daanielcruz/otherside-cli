import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import * as controllers from "@/engine/background/tasks/background-controllers.ts";
import { createMcpAutoBackgroundRunner } from "@/engine/mcp/auto-background.ts";
import { makeTuiObserverDeps } from "@/engine/queue/turn/__tests__/tui-observer-deps.ts";
import { makeTuiTurnObserver } from "@/engine/queue/turn/tui-observer.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import type { McpCallOutcome } from "@/kernel/mcp/client/call-runner.ts";
import { wireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { ToolProgress } from "@/kernel/std/types/events.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";

const CALL_ID = "toolu_mcp_row";
const TOOL_NAME = wireToolName("slow", "wait");
const HINT = "(ctrl+b to run in background)";
const INDEXING: Partial<TranscriptEntry> = {
  liveOutput: "Indexing files (35%)",
  liveMeter: { message: "Indexing files", ratio: 0.35 },
};

const savedTmux = process.env.TMUX;
const savedKind = getRuntimeKind();
let settleCall: (outcome: McpCallOutcome) => void = () => {};
let running: Promise<ToolResult> | undefined;

/** Starts the call the way a turn does, through the session's MCP call runner. */
function startCall(
  transportType: string,
  serverAwaitsAnswer: () => boolean = () => false,
): Promise<ToolResult> {
  running = createMcpAutoBackgroundRunner(serverAwaitsAnswer)({
    serverName: "slow",
    toolName: "wait",
    toolUseId: CALL_ID,
    transportType,
    ownerId: undefined,
    sessionId: "session-1",
    cwd: "/work",
    signal: undefined,
    progressSink: undefined,
    start: () =>
      new Promise<McpCallOutcome>((resolve) => {
        settleCall = resolve;
      }),
  });
  return running;
}

/** The live row of the call, started seven seconds ago. */
function liveRow(
  extra: Partial<TranscriptEntry> = {},
  view: { readOnly?: true; presentation?: TranscriptPresentation } = {},
): string[] {
  const entry: TranscriptEntry = {
    id: `t_${CALL_ID}`,
    kind: "tool",
    title: TOOL_NAME,
    text: "{}",
    startedAt: Date.now() - 7_200,
    ...extra,
  };
  const data = buildToolEntryData(entry);
  if (!data) throw new Error("the row was not built");
  const shown = view.readOnly ? { ...data, readOnly: true } : data;
  return formatToolLines(shown, 110, view.presentation).map((line) => stripAnsi(line).trimEnd());
}

beforeEach(() => {
  delete process.env.TMUX;
  setRuntimeKind("interactive");
});

afterEach(async () => {
  settleCall({ kind: "returned", result: { tool_use_id: CALL_ID, content: "done" } });
  await running;
  running = undefined;
  if (savedTmux === undefined) delete process.env.TMUX;
  else process.env.TMUX = savedTmux;
  setRuntimeKind(savedKind);
  controllers._resetForTests();
  clearBackgroundTasks();
});

describe("the live row of a running MCP call", () => {
  it("ticks its elapsed time with the background hint under it", () => {
    void startCall("stdio");

    expect(liveRow().slice(1)).toEqual([`${GUTTER_HEAD}Running… (7s)`, `${GUTTER_CONT}${HINT}`]);
  });

  it("names the doubled chord under tmux", () => {
    process.env.TMUX = "/tmp/tmux-501/default,1,0";
    void startCall("stdio");

    expect(liveRow().at(-1)).toBe(`${GUTTER_CONT}(ctrl+b ctrl+b (twice) to run in background)`);
  });

  it("keeps the server's progress and adds the elapsed time and hint under it", () => {
    void startCall("stdio");

    expect(liveRow(INDEXING).slice(1)).toEqual([
      `${GUTTER_HEAD}Indexing files (35%)`,
      `${GUTTER_CONT}Running… (7s)`,
      `${GUTTER_CONT}${HINT}`,
    ]);
  });

  it("draws the server's progress as a bar under its words in a detailed view", () => {
    void startCall("stdio");

    expect(liveRow(INDEXING, { presentation: "verbose" }).slice(1)).toEqual([
      `${GUTTER_HEAD}Indexing files`,
      `${GUTTER_CONT}${"█".repeat(7)}${"░".repeat(13)} 35%`,
      `${GUTTER_CONT}Running… (7s)`,
      `${GUTTER_CONT}${HINT}`,
    ]);
  });

  it("offers no hint for a call to an editor's own server", () => {
    void startCall("ws-ide");

    expect(liveRow().slice(1)).toEqual([`${GUTTER_HEAD}Running… (7s)`]);
  });

  it("offers no hint while background tasks are disabled", () => {
    process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
    try {
      void startCall("stdio");

      expect(liveRow().slice(1)).toEqual([`${GUTTER_HEAD}Running… (7s)`]);
    } finally {
      delete process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS;
    }
  });

  it("offers no hint while its server waits on the user's answer", () => {
    void startCall("stdio", () => true);

    expect(liveRow({ liveOutput: "Waiting for your answer" }).slice(1)).toEqual([
      `${GUTTER_HEAD}Waiting for your answer`,
      `${GUTTER_CONT}Running… (7s)`,
    ]);
  });

  it("offers no hint on a read-only copy of the row", () => {
    void startCall("stdio");

    expect(liveRow({}, { readOnly: true }).slice(1)).toEqual([`${GUTTER_HEAD}Running… (7s)`]);
  });

  it("reads as running in the background once the call has moved", async () => {
    const result = startCall("stdio");
    controllers.get(CALL_ID)?.signal();
    const handoff = await result;

    const rows = liveRow({
      id: `r_${CALL_ID}`,
      text: typeof handoff.content === "string" ? handoff.content : "",
      ...(handoff.meta ? { resultMeta: handoff.meta } : {}),
    });

    expect(rows.slice(1)).toEqual([`${GUTTER_HEAD}Running in the background (↓ to manage)`]);
  });
});

describe("the live output of a running MCP call", () => {
  it("keeps a report's meter only while the server still says out of what", async () => {
    const broker: BrokerHandle = {
      read: () => ({
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      }),
      dispatch: () => {},
    };
    let entries: readonly TranscriptEntry[] = [
      { id: `t_${CALL_ID}`, kind: "tool", title: TOOL_NAME, text: "{}", startedAt: Date.now() },
    ];
    const { observer } = makeTuiTurnObserver(
      makeTuiObserverDeps(
        { session: new Session("mcp-row", "/work"), broker, turnState: broker.read() },
        {
          setTranscript: (value) => {
            entries = typeof value === "function" ? value(entries) : value;
          },
          getTranscriptEntries: () => entries,
        },
      ),
    );
    const report = (progress: ToolProgress) =>
      observer.tool_dispatch_progress?.({
        kind: "tool_dispatch_progress",
        id: CALL_ID,
        name: TOOL_NAME,
        progress,
      });

    await report({ kind: "text", text: "Step 1 (50%)", meter: { message: "Step 1", ratio: 0.5 } });
    expect(entries[0]?.liveMeter).toEqual({ message: "Step 1", ratio: 0.5 });

    await report({ kind: "text", text: "Processing… 2" });
    expect(entries[0]?.liveOutput).toBe("Processing… 2");
    expect(entries[0]?.liveMeter).toBeUndefined();
  });
});
