import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// The task store persists under the config root, so this suite runs against a
// disposable one rather than writing rows into the real list.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), "otherside-viewed-thread-"));
const PREVIOUS_CONFIG_DIR = process.env.OTHERSIDE_CONFIG_DIR;
process.env.OTHERSIDE_CONFIG_DIR = CONFIG_DIR;

const {
  clear: clearBackgroundTasks,
  setForkId,
  setRoute,
  setTaskParked,
  setTaskStreamingOutput,
  setTaskThinking,
  setUsageSnapshot,
  startTask,
  completeTask,
} = await import("@/engine/background/tasks/background.ts");
const { routeForkEventToTask } = await import("@/engine/background/tasks/progress.ts");
const { queueAgentSteer, drainAgentSteers, clearAgentSteers } = await import(
  "@/engine/background/subagents/fork/steering.ts"
);
const { appStore, dispatch } = await import("@/store/app-store/index.ts");
const { queueActions } = await import("@/store/queue-store/index.ts");
const { generatorActiveRef } = await import("@/store/turn-run/index.ts");
const { threadOutputTokens, viewedProgress, viewedQueue, viewedStatus, viewedThreadBusy } =
  await import("@/ui/app/viewed-thread.ts");

const AGENT_FORK = "fork-viewed";
const initialAppState = appStore.getState();
const initialGeneratorActive = generatorActiveRef.current;

beforeEach(() => {
  appStore.setState(() => initialAppState);
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode: "yolo",
      multiProvider: false,
    },
  });
});

afterEach(() => {
  generatorActiveRef.current = initialGeneratorActive;
  dispatch({ type: "view/setViewingAgent", id: null });
  appStore.setState(() => initialAppState);
  clearBackgroundTasks();
  clearAgentSteers(AGENT_FORK);
  queueActions.clear();
});

afterAll(() => {
  if (PREVIOUS_CONFIG_DIR === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = PREVIOUS_CONFIG_DIR;
  removeScratch(CONFIG_DIR);
});

/** A running agent with its own route, its own spend, and its own fork. */
function openAgent(): string {
  const task = startTask({
    parentToolCallId: "call-1",
    agentName: "reviewer",
    agentId: "general-purpose",
    isBackgrounded: true,
  });
  setForkId(task.id, AGENT_FORK);
  setRoute(task.id, { provider: "codex", model: "gpt-6.1-terra" }, "low");
  setUsageSnapshot(task.id, { inputTokens: 400, outputTokens: 90 });
  dispatch({ type: "view/setViewingAgent", id: task.id });
  return task.id;
}

describe("the thread the chrome is describing", () => {
  it("answers for the leader while no agent document is open", () => {
    queueActions.push({ id: "q1", text: "later", expanded: "later" });
    const thread = viewedStatus();

    expect(thread.agent).toBeNull();
    expect(thread.broker.model).toBe("claude-opus-5-5");
    expect(thread.context).toBe(appStore.getState().usage.mainLastContext);
    expect(viewedQueue().queued).toHaveLength(1);
  });

  it("states the open agent's route and effort, keeping the session's own modes", () => {
    openAgent();
    const thread = viewedStatus();

    expect(thread.broker.provider).toBe("codex");
    expect(thread.broker.model).toBe("gpt-6.1-terra");
    expect(thread.broker.effort).toBe("low");
    // Permission and Multi-provider govern the session, not the thread inside it.
    expect(thread.broker.permissionMode).toBe("yolo");
    expect(thread.broker.multiProvider).toBe(false);
  });

  it("reports the open agent's own spend, with none of the leader's cache", () => {
    dispatch({
      type: "usage/setMainLastContext",
      value: {
        inputTokens: 100_000,
        outputTokens: 5_000,
        cacheCreationInputTokens: 20,
        cacheReadInputTokens: 30,
      },
    });
    openAgent();
    const thread = viewedStatus();

    expect(thread.context.inputTokens).toBe(400);
    expect(thread.context.outputTokens).toBe(90);
    expect(thread.context.cacheCreationInputTokens).toBe(0);
    expect(thread.context.cacheReadInputTokens).toBe(0);
  });

  it("keeps a fork context snapshot out of the parent's context and billing totals", () => {
    const parent = {
      inputTokens: 190_000,
      outputTokens: 10_000,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      contextTokens: 50_000,
    };
    dispatch({ type: "usage/setMainLastContext", value: parent });
    const mainTotals = appStore.getState().usage.mainTotals;
    const id = openAgent();
    setUsageSnapshot(id, { inputTokens: 290_000, outputTokens: 10_000, contextTokens: 75_000 });
    expect(viewedStatus().context.contextTokens).toBe(75_000);
    expect(viewedStatus().context.inputTokens).toBe(290_000);
    setUsageSnapshot(id, { inputTokens: 290_000, outputTokens: 10_000, contextTokens: null });
    setUsageSnapshot(id, { inputTokens: 290_000, outputTokens: 10_000 });
    expect(viewedStatus().context.contextTokens).toBeNull();
    expect(appStore.getState().usage.mainLastContext).toEqual(parent);
    setUsageSnapshot(id, { inputTokens: 290_000, outputTokens: 10_000, contextTokens: 0 });
    expect(viewedStatus().context.contextTokens).toBe(0);
    expect(appStore.getState().usage.mainLastContext).toEqual(parent);
    expect(appStore.getState().usage.mainTotals).toBe(mainTotals);
    dispatch({ type: "view/setViewingAgent", id: null });
    expect(viewedStatus().context.contextTokens).toBe(50_000);
  });

  it("follows the open agent's own run state and start time", () => {
    const id = openAgent();
    const running = viewedProgress();
    expect(running.busy).toBe(true);
    expect(running.startedAt).toBe(running.agent?.startedAt ?? null);
    expect(running.verb).toBe("Running");

    completeTask(id, { content: "done", isError: false });
    const finished = viewedProgress();
    expect(finished.busy).toBe(false);
    expect(finished.startedAt).toBeNull();
  });

  it("treats a parked agent as not busy until it wakes", () => {
    const id = openAgent();
    setTaskParked(id, true);
    const parked = viewedProgress();
    expect(parked.busy).toBe(false);
    expect(parked.startedAt).toBeNull();

    setTaskParked(id, false);
    expect(viewedProgress().busy).toBe(true);
  });

  it("keeps the leader's queue out of an open agent's document", () => {
    queueActions.push({ id: "q1", text: "for the leader", expanded: "for the leader" });
    openAgent();

    // Text typed here steers the agent; the leader's queued turn input never shows.
    expect(viewedQueue().queued).toHaveLength(0);
  });

  it("shows the open agent's pending steers until its turn drains them", () => {
    openAgent();
    queueAgentSteer(AGENT_FORK, { text: "focus on the tests", blocks: [] });

    expect(viewedQueue().queued).toMatchObject([{ text: "focus on the tests" }]);

    drainAgentSteers(AGENT_FORK);
    expect(viewedQueue().queued).toHaveLength(0);
  });

  it("counts messages other conversations sent the open agent apart from its steers", () => {
    const id = openAgent();
    const fromMain = { from: { kind: "main" }, to: { kind: "agent", id } } as const;
    queueAgentSteer(AGENT_FORK, { queueId: "first", text: "focus on the tests", blocks: [] });
    queueAgentSteer(AGENT_FORK, {
      text: "[From main]\nrun the suite",
      blocks: [],
      agentMessage: fromMain,
    });
    queueAgentSteer(AGENT_FORK, { queueId: "second", text: "then the docs", blocks: [] });
    queueAgentSteer(AGENT_FORK, {
      text: "[From main]\nthen report",
      blocks: [],
      agentMessage: fromMain,
    });

    const thread = viewedQueue();

    expect(thread.queued).toMatchObject([
      { id: "first", text: "focus on the tests" },
      { id: "second", text: "then the docs" },
    ]);
    expect(thread.waitingAgentMessages).toBe(2);
  });

  it("returns every readout to the leader once the document closes", () => {
    queueActions.push({ id: "q1", text: "for the leader", expanded: "for the leader" });
    openAgent();
    dispatch({ type: "view/setViewingAgent", id: null });

    const thread = viewedStatus();
    expect(thread.agent).toBeNull();
    expect(thread.broker.model).toBe("claude-opus-5-5");
    expect(viewedQueue().queued).toHaveLength(1);
  });

  it("falls back to the leader while a missing agent's document is still open", () => {
    const id = openAgent();
    queueActions.push({ id: "q1", text: "later", expanded: "later" });
    generatorActiveRef.current = true;
    expect(viewedQueue().isBusyLeader).toBe(false);
    clearBackgroundTasks();

    expect(appStore.getState().view.viewingAgentId).toBe(id);
    expect(viewedStatus().broker.model).toBe("claude-opus-5-5");
    expect(viewedStatus().context).toBe(appStore.getState().usage.mainLastContext);
    expect(viewedProgress().agent).toBeNull();
    expect(viewedQueue().queued).toMatchObject([{ id: "q1" }]);
    expect(viewedQueue().isBusyLeader).toBe(true);
    generatorActiveRef.current = false;
    expect(viewedThreadBusy()).toBe(false);
    expect(viewedProgress().busy).toBe(false);
    expect(viewedQueue().isBusyLeader).toBe(false);
  });

  it("reads route and account changes without a document switch", () => {
    const id = openAgent();
    expect(viewedStatus().agent?.signInId).toBeUndefined();

    setRoute(id, { provider: "codex", model: "gpt-6.3-astra", signInId: "extra-1" }, "high");
    const status = viewedStatus();
    expect(status.broker.model).toBe("gpt-6.3-astra");
    expect(status.agent?.signInId).toBe("extra-1");
  });

  it("isolates subagent reasoning and spinner direction from the parent", () => {
    dispatch({ type: "view/setThinkingStatus", status: "thinking" });
    dispatch({ type: "view/setSpinnerMode", mode: "responding" });
    const id = openAgent();
    setUsageSnapshot(id, { inputTokens: 80_000, outputTokens: 120 });

    const idleStream = viewedProgress();
    expect(idleStream.thinkingStatus).toBeNull();
    expect(idleStream.spinnerMode).toBe("requesting");
    expect(threadOutputTokens(idleStream.agent)).toBe(80_120);

    setTaskThinking(id, true, 10_000);
    expect(viewedProgress(11_000).thinkingStatus).toBe("thinking");
    expect(viewedProgress(11_000).spinnerMode).toBe("requesting");

    setTaskStreamingOutput(id, true, 13_500);
    expect(viewedProgress(14_000).thinkingStatus).toBe(3_500);
    expect(viewedProgress(14_000).spinnerMode).toBe("responding");
    expect(viewedProgress(16_000).thinkingStatus).toBeNull();

    routeForkEventToTask(id, {
      kind: "fork_thinking_delta",
      forkId: AGENT_FORK,
    });
    expect(viewedProgress().thinkingStatus).toBe("thinking");
    routeForkEventToTask(id, {
      kind: "fork_tool_dispatch_start",
      forkId: AGENT_FORK,
      toolCallId: "t1",
      toolName: "Bash",
      input: { command: "sleep 1" },
    });
    expect(viewedProgress().spinnerMode).toBe("requesting");
    expect(viewedProgress().thinkingStatus).toBeNull();
  });
});
