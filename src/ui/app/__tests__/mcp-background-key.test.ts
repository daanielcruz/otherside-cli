import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearBackgroundTasks, list } from "@/engine/background/tasks/background.ts";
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
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";

const CTRL_B_KEY = { name: "b", ctrl: true } as KeyEventData;
const TOOL_CALL_ID = "fixture-mcp-call";
const TOOL_NAME = wireToolName("fixture", "wait");
const WAIT_LIMIT_MS = 4000;

const disposers: (() => Promise<void>)[] = [];

beforeAll(() => registerAllProviders());

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** The rows the transcript draws for the call, whichever phase it is in. */
function callRows(): string[] {
  const entry = getTranscriptEntries().find((candidate) => candidate.id.endsWith(TOOL_CALL_ID));
  const data = entry ? buildToolEntryData(entry) : null;
  return data ? formatToolLines(data, 110).map((line) => stripAnsi(line).trimEnd()) : [];
}

/**
 * The real dispatch, turn loop and root key handler over a provider that calls
 * one MCP tool, then replies. The call runs until the case is over.
 */
function mcpCallHarness() {
  const savedTmux = process.env.TMUX;
  delete process.env.TMUX;
  const root = mkdtempSync(join(tmpdir(), "mcp-background-key-"));
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const savedRuntime = getRuntimeKind();
  setRuntimeKind("interactive");
  const provider = providers.get("anthropic");
  const session = new Session("mcp-background-key", root);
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
  const started = Promise.withResolvers<void>();
  const handler: ToolHandler = {
    schema: { name: TOOL_NAME, description: "Waits", inputSchema: { type: "object" } },
    run: (call, ctx) =>
      createMcpAutoBackgroundRunner(() => false)({
        serverName: "fixture",
        toolName: "wait",
        toolUseId: call.id,
        transportType: "stdio",
        ownerId: undefined,
        sessionId: session.id,
        cwd: root,
        signal: ctx.abortSignal,
        progressSink: undefined,
        start: ({ signal }) => {
          started.resolve();
          return new Promise((resolve) => {
            signal?.addEventListener("abort", () =>
              resolve({ kind: "failed", message: "stopped", aborted: true }),
            );
          });
        },
      }),
  };
  tools.register(handler);
  const requestBodies: string[] = [];
  const toolRound = async function* (): AsyncGenerator<ProviderEvent> {
    yield { kind: "message_start", id: "fixture-tool-round" };
    yield { kind: "tool_call_complete", id: TOOL_CALL_ID, name: TOOL_NAME, input: {} };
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
    tools.unregister(TOOL_NAME);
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
  return {
    ui,
    keys,
    started: started.promise,
    requestBodies,
    turnEnded: () => until(() => !runningRef.current, "the turn to end"),
  };
}

describe("the background key over a running MCP call", () => {
  it("moves the call to the background at once and tells the model the user moved it", async () => {
    const harness = mcpCallHarness();
    harness.ui.submit("fixture prompt");
    await harness.started;
    const hint = `${GUTTER_CONT}(ctrl+b to run in background)`;
    await until(() => callRows().includes(hint), "the background key hint");
    expect(callRows()).toContain(hint);

    expect(harness.keys.handleKey(CTRL_B_KEY)).toBe(true);
    await harness.turnEnded();

    const [task] = list();
    expect(task?.kind).toBe("mcp");
    expect(task?.status).toBe("running");
    expect(harness.requestBodies).toHaveLength(2);
    expect(harness.requestBodies[1]).toContain(
      `MCP tool \\"fixture - wait\\" was manually backgrounded by user as task ${task?.id}`,
    );
    expect(callRows().slice(1)).toEqual([`${GUTTER_HEAD}Running in the background (↓ to manage)`]);
  });

  it("still moves the call for queued messages sent now, saying a message moved it", async () => {
    const harness = mcpCallHarness();
    harness.ui.submit("fixture prompt");
    await harness.started;
    harness.ui.submit("fixture queued prompt");
    expect(harness.ui.sendQueuedNow()).toBe(true);
    await harness.turnEnded();

    expect(harness.requestBodies[1]).toContain(
      "so that a message that arrived while it was running can reach you",
    );
    expect(callRows().slice(1)).toEqual([`${GUTTER_HEAD}Running in the background (↓ to manage)`]);
  });
});
