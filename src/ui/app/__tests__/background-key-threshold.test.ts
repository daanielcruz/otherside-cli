import { afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import {
  createMcpAutoBackgroundRunner,
  stopBackgroundMcpCalls,
} from "@/engine/mcp/auto-background.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import { Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import * as tools from "@/engine/tools/registry.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { wireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolHandler } from "@/kernel/std/tool-contract.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import { queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { getTranscriptEntries, transcriptStore } from "@/store/transcript/index.ts";
import {
  handleSlashRef,
  recordPanelCommitRef,
  runningRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { StringContainer } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const CTRL_B_KEY = { name: "b", ctrl: true } as KeyEventData;
const CALL_ID = "fixture-threshold-call";
const HINT = `${GUTTER_CONT}(ctrl+b to run in background)`;
const WAIT_LIMIT_MS = 4000;
const THRESHOLD_MS = backgroundControllers.FOREGROUND_PROGRESS_THRESHOLD_MS;

type CallKind = "Bash" | "Agent" | "MCP";

const disposers: (() => Promise<void>)[] = [];

beforeAll(() => registerAllProviders());

afterEach(async () => {
  setSystemTime();
  for (const dispose of disposers.splice(0)) await dispose();
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

function callEntry() {
  return getTranscriptEntries().find((entry) => entry.id.endsWith(CALL_ID));
}

/** The rows the transcript draws for the call, below its title. */
function callRows(): string[] {
  const entry = callEntry();
  const [settled] = entry ? mapTranscriptEntries([entry]) : [];
  return settled
    ? entryLines(settled, 110)
        .slice(1)
        .map((line) => stripAnsi(line).trimEnd())
    : [];
}

function waitsUntilAborted(call: { id: string }, signal: AbortSignal | undefined) {
  return new Promise<ToolResult>((resolve) => {
    signal?.addEventListener("abort", () => resolve({ tool_use_id: call.id, content: "stopped" }));
  });
}

function fixtureHandler(kind: CallKind, session: Session, cwd: string): ToolHandler {
  const name = kind === "MCP" ? wireToolName("fixture", "wait") : kind;
  return {
    schema: { name, description: "Waits", inputSchema: { type: "object" } },
    run: (call, ctx) => {
      if (kind !== "MCP") return waitsUntilAborted(call, ctx.abortSignal);
      return createMcpAutoBackgroundRunner(() => false)({
        serverName: "fixture",
        toolName: "wait",
        toolUseId: call.id,
        transportType: "stdio",
        ownerId: undefined,
        sessionId: session.id,
        cwd,
        signal: ctx.abortSignal,
        progressSink: undefined,
        start: ({ signal }) =>
          new Promise((resolve) => {
            signal?.addEventListener("abort", () =>
              resolve({ kind: "failed", message: "stopped", aborted: true }),
            );
          }),
      });
    },
  };
}

function callInput(kind: CallKind): Record<string, unknown> {
  if (kind === "Bash") return { command: "fixture-wait", description: "wait" };
  if (kind === "Agent") {
    return { subagent_type: "general-purpose", description: "fixture agent", prompt: "wait" };
  }
  return {};
}

/**
 * The real dispatch, turn loop and root key handler over a provider that makes
 * one call of `kind`, then replies. The call runs until the case is over.
 */
async function startCall(kind: CallKind) {
  const savedTmux = process.env.TMUX;
  delete process.env.TMUX;
  const root = mkdtempSync(join(tmpdir(), "background-key-threshold-"));
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const savedRuntime = getRuntimeKind();
  setRuntimeKind("interactive");
  const provider = providers.get("anthropic");
  const session = new Session("background-key-threshold", root);
  const broker = new Broker(
    {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode: "yolo",
      multiProvider: false,
    },
    {
      findModel: () => ({ provider: "anthropic" }),
      effortLevelsForModel: () => ["high"],
      defaultEffortForModel: () => "high",
      defaultModelForProvider: () => "claude-opus-5-5",
    },
  );
  const agent = new Agent({ session, broker, config: { ...DEFAULT_CONFIG, memoryRecall: false } });
  const handler = fixtureHandler(kind, session, root);
  const toolName = handler.schema.name;
  const replacedTool = tools.get(toolName);
  tools.register(handler);
  const requestBodies: string[] = [];
  const toolRound = async function* (): AsyncGenerator<ProviderEvent> {
    yield { kind: "message_start", id: "fixture-tool-round" };
    yield { kind: "tool_call_complete", id: CALL_ID, name: toolName, input: callInput(kind) };
    yield { kind: "message_stop", stop_reason: "tool_calls" };
  };
  const reply = async function* (): AsyncGenerator<ProviderEvent> {
    yield { kind: "message_start", id: "fixture-reply" };
    yield { kind: "text_delta", text: "fixture reply" };
    yield { kind: "message_stop", stop_reason: "stop" };
  };
  providers.register({
    ...provider,
    startStreamAttempt: (_ctx, body) => {
      requestBodies.push(JSON.stringify(body));
      return { events: requestBodies.length === 1 ? toolRound() : reply(), abort: () => {} };
    },
  });
  sessionTitleActions.setAttempted(true);
  transcriptStore.setState(() => ({ entries: [] }));
  setPromptText("");
  queueActions.clear();
  const previousRefs = {
    run: runSubmittedTurnRef.current,
    slash: handleSlashRef.current,
    submit: submitPromptRef.current,
    panel: recordPanelCommitRef.current,
  };
  const ui = createStringViewSubmit({ session, broker, agent, version: "fixture", exit: () => {} });
  const transcript = new StringViewTranscript();
  const prompt = new StringViewPrompt(() => {});
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  const keys = new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    new StringViewOverlayHost(),
    ui.cancel,
    ui.backgroundCurrentTool,
    ui.cancelLoop,
    ui.sendQueuedNow,
  );
  keys.mount({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    currentFocus: () => prompt,
  });
  disposers.push(async () => {
    keys.unmount();
    if (runningRef.current) ui.cancel();
    await until(() => !runningRef.current, "the turn to end").catch(() => {});
    stopBackgroundMcpCalls();
    ui.dispose();
    runSubmittedTurnRef.current = previousRefs.run;
    handleSlashRef.current = previousRefs.slash;
    submitPromptRef.current = previousRefs.submit;
    recordPanelCommitRef.current = previousRefs.panel;
    await enqueueWrite(sessionPathForCwd(root, session.id), async () => {});
    broker.release();
    if (replacedTool === undefined) tools.unregister(toolName);
    else tools.register(replacedTool);
    providers.register(provider);
    clearBackgroundTasks();
    emitQueue._resetForTests();
    queueActions.clear();
    setPromptText("");
    sessionTitleActions.setAttempted(false);
    setRuntimeKind(savedRuntime);
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedTmux !== undefined) process.env.TMUX = savedTmux;
    removeScratch(root);
  });

  // The call and its row both start after this, so a clock set from it reads
  // either as having run at most as long.
  const submittedAt = Date.now();
  ui.submit("fixture prompt");
  // The row shows as soon as the response ends; the call runs once its row has a clock.
  await until(
    () =>
      callEntry()?.startedAt !== undefined &&
      backgroundControllers.get(CALL_ID)?.hasStarted?.() !== false,
    "the running call",
  );
  return {
    keys,
    submittedAt,
    requestBodies,
    /** Whether the key moved the call: the turn goes on without its result. */
    moved: async () => {
      await until(() => !runningRef.current, "the turn to end");
      return requestBodies.length === 2;
    },
  };
}

describe("a running call's row and the background key, before the call has run 2s", () => {
  it("reads a Bash call as plain Running…, and the key leaves the call where it is", async () => {
    const call = await startCall("Bash");
    setSystemTime(new Date(call.submittedAt + THRESHOLD_MS - 1));

    expect(callRows()).toEqual([`${GUTTER_HEAD}Running…`]);
    call.keys.handleKey(CTRL_B_KEY);
    expect(backgroundControllers.get(CALL_ID)?.isBackgrounded()).toBe(false);
    expect(callRows()).toEqual([`${GUTTER_HEAD}Running…`]);
    setSystemTime();
    await Bun.sleep(50);
    expect(call.requestBodies).toHaveLength(1);
  });

  it("reads an MCP call as plain Running… with no hint, and the key still moves it", async () => {
    const call = await startCall("MCP");
    setSystemTime(new Date(call.submittedAt + THRESHOLD_MS - 1));

    expect(callRows()).toEqual([`${GUTTER_HEAD}Running…`]);
    expect(call.keys.handleKey(CTRL_B_KEY)).toBe(true);
    setSystemTime();
    expect(await call.moved()).toBe(true);
  });

  it("offers no hint under an Agent call, and the key still moves it", async () => {
    const call = await startCall("Agent");
    setSystemTime(new Date(call.submittedAt + THRESHOLD_MS - 1));

    expect(callRows()).toEqual([`${GUTTER_HEAD}Initializing…`]);
    expect(call.keys.handleKey(CTRL_B_KEY)).toBe(true);
    setSystemTime();
    expect(await call.moved()).toBe(true);
  });
});

describe("a running call's row and the background key, once the call has run 2s", () => {
  for (const kind of ["Bash", "MCP"] as const) {
    it(`shows a ${kind} call's elapsed time and the hint, and the key moves it`, async () => {
      const call = await startCall(kind);
      setSystemTime(new Date(Date.now() + THRESHOLD_MS));

      expect(callRows()).toEqual([`${GUTTER_HEAD}Running… (2s)`, HINT]);
      expect(call.keys.handleKey(CTRL_B_KEY)).toBe(true);
      setSystemTime();
      expect(await call.moved()).toBe(true);
    });
  }

  it("shows the hint under an Agent call, and the key moves it", async () => {
    const call = await startCall("Agent");
    setSystemTime(new Date(Date.now() + THRESHOLD_MS));

    expect(callRows()).toEqual([`${GUTTER_HEAD}Initializing…`, HINT]);
    expect(call.keys.handleKey(CTRL_B_KEY)).toBe(true);
    setSystemTime();
    expect(await call.moved()).toBe(true);
  });
});
