import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import { FOREGROUND_PROGRESS_THRESHOLD_MS } from "@/engine/background/tasks/background-controllers.ts";
import { createMcpAutoBackgroundRunner } from "@/engine/mcp/auto-background.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { createSendNow, SEND_NOW_RECHECK_MS } from "@/engine/queue/runtime/turn/send-now.ts";
import { Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import * as tools from "@/engine/tools/registry.ts";
import {
  answer as answerPermission,
  clear as clearPermissions,
  PermissionResults,
  peek as peekPermission,
} from "@/kernel/channels/permission.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolHandler } from "@/kernel/std/tool-contract.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import { getQueueMessages, type QueuedMessage, queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { transcriptStore } from "@/store/transcript/index.ts";
import {
  handleSlashRef,
  recordPanelCommitRef,
  runningRef,
  runSubmittedTurnRef,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import { waitingQueuedPrompts } from "@/ui/app/dispatch/send-now.ts";
import { createStringViewSubmit } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import {
  queueRemoteMessage,
  routeIncomingMessage,
} from "@/ui/app/remote/string-view-remote-sync.ts";

interface Fixture {
  sendNow: () => boolean;
  cuts: () => number;
  backgrounded: () => number;
  /** Runs the next scheduled look, as the recheck timer would. */
  lookAgain: () => void;
  pendingLooks: () => number;
  setTurn: (generation: number | null) => void;
  setToolsRunning: (running: boolean, canBackground?: boolean) => void;
  setPermissionPending: (pending: boolean) => void;
}

function sendNowFixture(): Fixture {
  let generation: number | null = 1;
  let toolsRunning = false;
  let canBackground = false;
  let permissionPending = false;
  let cuts = 0;
  let backgrounded = 0;
  const looks: (() => void)[] = [];
  const sendNow = createSendNow({
    liveTurnGeneration: () => generation,
    waitingPrompts: waitingQueuedPrompts,
    toolsRunning: () => toolsRunning,
    permissionPending: () => permissionPending,
    backgroundCurrentTool: () => {
      if (!canBackground) return false;
      backgrounded += 1;
      return true;
    },
    endTurnForQueuedInput: () => {
      cuts += 1;
    },
    schedule: (callback, ms) => {
      expect(ms).toBe(SEND_NOW_RECHECK_MS);
      looks.push(callback);
      return () => {
        const at = looks.indexOf(callback);
        if (at >= 0) looks.splice(at, 1);
      };
    },
  });
  return {
    sendNow,
    cuts: () => cuts,
    backgrounded: () => backgrounded,
    lookAgain: () => looks.shift()?.(),
    pendingLooks: () => looks.length,
    setTurn: (next) => {
      generation = next;
    },
    setPermissionPending: (pending) => {
      permissionPending = pending;
    },
    setToolsRunning: (running, background = false) => {
      toolsRunning = running;
      canBackground = background;
    },
  };
}

function queue(text: string, extra: Partial<QueuedMessage> = {}): void {
  queueActions.push({ id: text, text, expanded: text, ...extra });
}

let fixture: Fixture;

beforeEach(() => {
  fixture = sendNowFixture();
});

afterEach(() => queueActions.clear());

describe("the send-now key", () => {
  it("never cuts an idle prompt awaiting its own preflight hooks", async () => {
    const guard = new TurnGuard();
    const hook = Promise.withResolvers<void>();
    const started: string[] = [];
    const submit = createSubmitPrompt({
      turnGuard: guard,
      promptHookGate: async (_text, run) => {
        await hook.promise;
        await run([]);
        return true;
      },
      runSubmittedTurn: async (text) => {
        started.push(text);
      },
      handleSlash: () => false,
      requestBackgroundResume: () => {},
      showDismissibleError: () => {},
    });
    queue("old queue");
    const pending = submit({
      text: "fresh idle",
      enqueue: () => {
        throw new Error("fresh prompt was queued");
      },
    });
    const sendNow = createSendNow({
      liveTurnGeneration: () => guard.runningGeneration,
      waitingPrompts: waitingQueuedPrompts,
      toolsRunning: () => false,
      permissionPending: () => false,
      backgroundCurrentTool: () => false,
      endTurnForQueuedInput: () => guard.abort(),
    });
    const acted = sendNow();
    hook.resolve();
    await pending;
    expect(started).toEqual(["fresh idle"]);
    expect(acted).toBe(false);
  });
  it("cuts a streaming reply at once when a prompt is queued", () => {
    queue("now one");

    expect(fixture.sendNow()).toBe(true);

    expect(fixture.cuts()).toBe(1);
    expect(fixture.pendingLooks()).toBe(0);
  });

  it("waits out an open permission prompt, then moves the approved tool", () => {
    queue("after approval");
    fixture.setToolsRunning(true, true);
    fixture.setPermissionPending(true);

    fixture.sendNow();
    fixture.lookAgain();
    fixture.lookAgain();
    fixture.lookAgain();
    expect([fixture.backgrounded(), fixture.cuts()]).toEqual([0, 0]);

    fixture.setPermissionPending(false);
    fixture.lookAgain();
    expect(fixture.backgrounded()).toBe(1);
    expect(fixture.cuts()).toBe(0);
  });

  it("does nothing while no turn runs", () => {
    queue("held");
    fixture.setTurn(null);

    expect(fixture.sendNow()).toBe(false);
    expect([fixture.cuts(), fixture.pendingLooks()]).toEqual([0, 0]);
  });

  it("waits for a queued prompt whose hooks still run, then sends it", () => {
    queue("screening", { screening: { state: "pending" } });

    fixture.sendNow();
    expect(fixture.cuts()).toBe(0);
    fixture.lookAgain();
    expect(fixture.cuts()).toBe(0);

    queueActions.settleScreening("screening", {
      state: "passed",
      additionalContext: [],
      under: { hooks: "[]", permissionMode: "default" },
    });
    fixture.lookAgain();
    expect(fixture.cuts()).toBe(1);
  });

  it("moves a running tool to the background instead of cutting the turn", () => {
    queue("now one");
    fixture.setToolsRunning(true, true);

    fixture.sendNow();
    expect([fixture.cuts(), fixture.backgrounded()]).toEqual([0, 1]);

    // The turn reached its boundary and took the prompt in, so nothing is left to send.
    queueActions.clear();
    fixture.lookAgain();
    fixture.lookAgain();
    expect(fixture.cuts()).toBe(0);
    expect(fixture.pendingLooks()).toBe(0);
  });

  it("gives a tool that cannot move two looks of grace, then cuts the turn", () => {
    queue("now one");
    fixture.setToolsRunning(true);

    fixture.sendNow();
    fixture.lookAgain();
    expect(fixture.cuts()).toBe(0);
    fixture.lookAgain();
    expect(fixture.cuts()).toBe(1);
  });

  it("waits one look for a draft sent with the key to reach the queue", () => {
    fixture.sendNow();
    expect(fixture.cuts()).toBe(0);

    queue("draft sent with the key");
    fixture.lookAgain();
    expect(fixture.cuts()).toBe(1);
  });

  it("lapses when nothing reaches the queue", () => {
    fixture.sendNow();
    fixture.lookAgain();

    expect([fixture.cuts(), fixture.pendingLooks()]).toEqual([0, 0]);
  });

  it("lapses when its turn ends before a safe point", () => {
    queue("screening", { screening: { state: "pending" } });
    fixture.sendNow();
    fixture.setTurn(2);
    queueActions.clear();
    queue("next turn's input");

    fixture.lookAgain();

    expect([fixture.cuts(), fixture.pendingLooks()]).toEqual([0, 0]);
  });

  it("leaves a queued command for its own turn", () => {
    queue("/help");

    fixture.sendNow();
    fixture.lookAgain();

    expect(fixture.cuts()).toBe(0);
  });
});

describe("when the model reads a prompt queued behind a running tool", () => {
  const TOOL_CALL_ID = "fixture-running-call";
  const TOOL_FINISHED = "fixture tool ran to its end";
  const QUEUED = "fixture queued prompt";
  // Longer than the send-now recheck, so a request still waiting has looked again.
  const SETTLE_MS = SEND_NOW_RECHECK_MS * 2;
  // Under the test's own timeout, so a wait that never ends names what it waited for.
  const WAIT_LIMIT_MS = 4000;
  /** The running tool kinds a queued prompt can meet; each is a fixture over the real dispatch. */
  type ToolKind = "Bash" | "Agent" | "MCP";

  beforeAll(() => registerAllProviders());
  afterEach(() => setSystemTime());

  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_LIMIT_MS;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(5);
    }
  }

  /**
   * The real dispatch, turn loop and drainer over a provider that calls one tool,
   * then replies. The tool runs until released, so each case decides whether it
   * finishes or moves to the background first.
   */
  function runningToolHarness(kind: ToolKind, permissionMode: PermissionMode = "yolo") {
    const root = mkdtempSync(join(tmpdir(), "queued-behind-tool-"));
    const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const savedRuntime = getRuntimeKind();
    // An MCP call moves to the background only in a session with a terminal.
    setRuntimeKind("interactive");
    const provider = providers.get("anthropic");
    const session = new Session("queued-behind-tool", root);
    const broker = new Broker(
      {
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort: "high",
        fastMode: false,
        permissionMode,
        multiProvider: false,
      },
      {
        findModel: () => ({ provider: "anthropic" }),
        effortLevelsForModel: () => ["high"],
        defaultEffortForModel: () => "high",
        defaultModelForProvider: () => "claude-opus-5-5",
      },
    );
    const agent = new Agent({
      session,
      broker,
      config: { ...DEFAULT_CONFIG, memoryRecall: false },
    });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const ranToEnd = async (): Promise<string> => {
      started.resolve();
      await finish.promise;
      return TOOL_FINISHED;
    };
    const toolName = kind === "MCP" ? "FixtureMcpWait" : kind;
    const input =
      kind === "Agent"
        ? { subagent_type: "general-purpose", description: "fixture agent", prompt: "wait" }
        : kind === "Bash"
          ? { command: "fixture-wait", description: "wait" }
          : {};
    const handler: ToolHandler = {
      schema: {
        name: toolName,
        description: "Waits until released",
        inputSchema: { type: "object" },
      },
      run: async (call, ctx) => {
        if (kind !== "MCP") return { tool_use_id: call.id, content: await ranToEnd() };
        return createMcpAutoBackgroundRunner(() => false)({
          serverName: "fixture",
          toolName: "wait",
          toolUseId: call.id,
          transportType: "stdio",
          ownerId: undefined,
          sessionId: session.id,
          cwd: root,
          signal: ctx.abortSignal,
          progressSink: undefined,
          start: async () => ({
            kind: "returned",
            result: { tool_use_id: call.id, content: await ranToEnd() },
          }),
        });
      },
    };
    const replacedTool = tools.get(toolName);
    tools.register(handler);
    const requestBodies: string[] = [];
    const toolRound = async function* (): AsyncGenerator<ProviderEvent> {
      yield { kind: "message_start", id: "fixture-tool-round" };
      yield { kind: "tool_call_complete", id: TOOL_CALL_ID, name: toolName, input };
      yield { kind: "message_stop", stop_reason: "tool_calls" };
    };
    const reply = async function* (): AsyncGenerator<ProviderEvent> {
      yield { kind: "message_start", id: `fixture-reply-${requestBodies.length}` };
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
    const ui = createStringViewSubmit({
      session,
      broker,
      agent,
      version: "fixture",
      exit: () => {},
    });
    return {
      ui,
      session,
      started: started.promise,
      finishTool: () => finish.resolve(),
      requestBodies,
      /** The prompt as the model reads it once a running turn takes it in. */
      readsQueued: (body: string | undefined, text: string) =>
        body?.includes(`while you were working:\\n${text}`) === true,
      /** A paired device's message, routed the way the remote sync routes it. */
      sendFromPairedDevice: (text: string) =>
        routeIncomingMessage(
          { text },
          {
            isTurnLive: runningRef.current,
            queue: (message) => queueRemoteMessage(session, message),
            submit: submitPromptRef.current,
          },
        ),
      turnEnded: () => until(() => !runningRef.current, "the turn to end"),
      // A call moved to the background is never released, so no completion of
      // this case reaches the next one.
      dispose: async () => {
        if (runningRef.current) ui.cancel();
        await until(() => !runningRef.current, "the turn to end").catch(() => {});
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
        clearPermissions();
        clearBackgroundTasks();
        emitQueue._resetForTests();
        queueActions.clear();
        setPromptText("");
        sessionTitleActions.setAttempted(false);
        setRuntimeKind(savedRuntime);
        if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
        else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
        removeScratch(root);
      },
    };
  }

  for (const kind of ["Bash", "Agent", "MCP"] as const) {
    it(`leaves a running ${kind} call in the foreground for a prompt queued with Enter, and reads the prompt with its result`, async () => {
      const harness = runningToolHarness(kind);
      try {
        harness.ui.submit("fixture prompt");
        await harness.started;
        harness.ui.submit(QUEUED);
        await Bun.sleep(SETTLE_MS);

        // Nothing moved and nothing was cut: the model has not been asked again.
        expect(harness.requestBodies).toHaveLength(1);
        expect(getQueueMessages().map((entry) => entry.text)).toEqual([QUEUED]);

        harness.finishTool();
        await harness.turnEnded();

        expect(harness.requestBodies).toHaveLength(2);
        expect(harness.requestBodies[1]).toContain(TOOL_FINISHED);
        expect(harness.readsQueued(harness.requestBodies[1], QUEUED)).toBe(true);
        expect(getQueueMessages()).toEqual([]);
      } finally {
        await harness.dispose();
      }
    });

    it(`moves a running ${kind} call to the background on send-now, and reads the prompt before the call ends`, async () => {
      const harness = runningToolHarness(kind);
      try {
        harness.ui.submit("fixture prompt");
        await harness.started;
        harness.ui.submit(QUEUED);
        // A command only moves once it has run past the progress threshold.
        setSystemTime(new Date(Date.now() + FOREGROUND_PROGRESS_THRESHOLD_MS));
        expect(harness.ui.sendQueuedNow()).toBe(true);
        await Bun.sleep(SETTLE_MS);
        setSystemTime();
        await harness.turnEnded();

        expect(harness.requestBodies).toHaveLength(2);
        expect(harness.requestBodies[1]).not.toContain(TOOL_FINISHED);
        expect(harness.readsQueued(harness.requestBodies[1], QUEUED)).toBe(true);
        expect(getQueueMessages()).toEqual([]);
      } finally {
        await harness.dispose();
      }
    });
  }

  it("leaves a running command in the foreground for a paired device's prompt, and reads it with the result", async () => {
    const harness = runningToolHarness("Bash");
    try {
      harness.ui.submit("fixture prompt");
      await harness.started;
      await harness.sendFromPairedDevice("fixture from phone");
      await Bun.sleep(SETTLE_MS);

      expect(harness.requestBodies).toHaveLength(1);
      expect(getQueueMessages().map((entry) => entry.origin)).toEqual(["paired-device"]);

      harness.finishTool();
      await harness.turnEnded();

      expect(harness.requestBodies).toHaveLength(2);
      expect(harness.requestBodies[1]).toContain(TOOL_FINISHED);
      expect(harness.readsQueued(harness.requestBodies[1], "fixture from phone")).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  for (const sendNow of [false, true]) {
    it(`keeps a prompt queued ${sendNow ? "with send-now" : "with Enter"} waiting while a permission prompt is open${sendNow ? ", then moves the approved command" : " and through the approved command"}`, async () => {
      const harness = runningToolHarness("Bash", "default");
      try {
        harness.ui.submit("fixture prompt");
        await until(() => peekPermission() !== null, "the permission prompt");
        harness.ui.submit(QUEUED);
        if (sendNow) expect(harness.ui.sendQueuedNow()).toBe(true);
        await Bun.sleep(SETTLE_MS);

        // The call has not started, so there is nothing to move and the turn is not cut.
        expect(harness.requestBodies).toHaveLength(1);
        expect(getQueueMessages().map((entry) => entry.text)).toEqual([QUEUED]);
        const pending = peekPermission();
        expect(pending?.toolName).toBe("Bash");

        answerPermission(pending?.id ?? "", PermissionResults.allow());
        await harness.started;
        if (sendNow) {
          setSystemTime(new Date(Date.now() + FOREGROUND_PROGRESS_THRESHOLD_MS));
          await Bun.sleep(SETTLE_MS);
          setSystemTime();
        } else {
          await Bun.sleep(SETTLE_MS);
          expect(harness.requestBodies).toHaveLength(1);
          harness.finishTool();
        }
        await harness.turnEnded();

        expect(harness.requestBodies).toHaveLength(2);
        expect(harness.requestBodies[1]?.includes(TOOL_FINISHED)).toBe(!sendNow);
        expect(harness.readsQueued(harness.requestBodies[1], QUEUED)).toBe(true);
      } finally {
        await harness.dispose();
      }
    });
  }
});
