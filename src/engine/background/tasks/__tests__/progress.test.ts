import { afterEach, describe, expect, test } from "bun:test";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { routeResumedEvent } from "@/engine/background/subagents/resume-events.ts";
import {
  agentTaskRoute,
  appendAction,
  appendShellOutput,
  clear,
  completeTask,
  get,
  list,
  reopenTask,
  setUsageSnapshot,
  startShellTask,
  startTask,
  taskRunRef,
} from "@/engine/background/tasks/background.ts";
import {
  agentRunRoute,
  aggregateSubtreeProgress,
  ensureChildTaskIdMap,
  resolveTaskIdForForkEvent,
  routeForkEventToTask,
} from "@/engine/background/tasks/progress.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

afterEach(() => {
  clear();
});

describe("agent run identity", () => {
  test("uses the task's own complete provider-model pair when its atomic route is absent", () => {
    const task = { provider: "codex", model: "worker", signInId: "x2" } as const;
    expect(agentTaskRoute(task)).toEqual(task);
    expect(agentTaskRoute({ ...task, route: { provider: "codex", model: "canonical" } })).toEqual({
      ...task,
      model: "canonical",
    });
    expect(agentTaskRoute({ provider: task.provider, signInId: "x2" })).toBeUndefined();
    expect(agentTaskRoute({ model: task.model })).toBeUndefined();
    expect(agentTaskRoute(undefined)).toBeUndefined();
  });

  test("a fork reads the sign-in of its own provider and follows quota reroutes", () => {
    const sessionId = "route-fixture";
    openSessionSignIns(sessionId, { anthropic: "x1", codex: "x3" });
    try {
      const task = startTask({ parentToolCallId: "call", agentName: "worker" });
      expect(task.route).toBeUndefined();
      expect(task.signInId).toBeUndefined();
      const ref = { sessionId: `${sessionId}/child`, cwd: "/project", model: "shared" };
      const start = { kind: "fork_start", forkId: task.id, name: task.agentName } as const;
      routeForkEventToTask(task.id, { ...start, ...agentRunRoute({ ...ref, provider: "codex" }) });
      expect(get(task.id)?.route).toEqual({ provider: "codex", model: "shared" });
      expect(get(task.id)?.signInId).toBe("x3");
      routeForkEventToTask(task.id, { ...start, ...agentRunRoute({ ...ref, provider: "xai" }) });
      expect(get(task.id)?.route).toEqual({ provider: "xai", model: "shared" });
      expect(get(task.id)?.signInId).toBeNull();
      routeForkEventToTask(task.id, { ...start, provider: "anthropic", model: "new" });
      expect(get(task.id)?.signInId).toBeUndefined();
    } finally {
      closeSessionSignIns(sessionId);
    }
  });

  test("a resumed task rejects late identity events and keeps a nested fork on its own row", () => {
    const task = startTask({ parentToolCallId: "call", agentName: "worker" });
    const first = taskRunRef(task);
    const event = {
      kind: "fork_start",
      forkId: task.id,
      name: "worker",
      provider: "codex",
      model: "m",
      signInId: "x2",
    } as const;
    routeForkEventToTask(task.id, event);
    completeTask(task.id, { content: "done", isError: false });
    const resumed = reopenTask(task.id, { provider: "anthropic", model: "other", signInId: null });
    if (!resumed) throw new Error("expected a resumed task");
    expect(resumed.signInId).toBeNull();
    const current = taskRunRef(resumed);
    routeResumedEvent(current, { ...event, signInId: "x4" });
    routeResumedEvent(first, event);
    const child = startTask({
      parentToolCallId: "nested",
      parentTaskId: task.id,
      agentName: "nested",
    });
    routeResumedEvent(current, { ...event, forkId: child.id, parentToolCallId: "nested" });
    expect(get(child.id)?.signInId).toBe("x2");
    expect(get(task.id)?.signInId).toBe("x4");
  });
});

describe("aggregateSubtreeProgress", () => {
  test("sums tokens and tool uses across the full descendant tree", () => {
    const parent = startTask({
      parentToolCallId: "p0",
      agentName: "Parent",
      isBackgrounded: true,
    });
    const child = startTask({
      parentToolCallId: "c0",
      parentTaskId: parent.id,
      agentName: "Child",
      isBackgrounded: true,
    });
    const grandchild = startTask({
      parentToolCallId: "g0",
      parentTaskId: child.id,
      agentName: "Grandchild",
      isBackgrounded: true,
    });
    const sibling = startTask({
      parentToolCallId: "s0",
      agentName: "Sibling",
      isBackgrounded: true,
    });

    setUsageSnapshot(parent.id, { inputTokens: 100, outputTokens: 10 });
    setUsageSnapshot(child.id, { inputTokens: 200, outputTokens: 20 });
    setUsageSnapshot(grandchild.id, { inputTokens: 300, outputTokens: 30 });
    setUsageSnapshot(sibling.id, { inputTokens: 999, outputTokens: 9 });

    appendAction(parent.id, {
      id: "a1",
      toolName: "Agent",
      argsLabel: "spawn",
      running: false,
      ts: 1,
    });
    appendAction(child.id, {
      id: "a2",
      toolName: "Agent",
      argsLabel: "spawn",
      running: false,
      ts: 2,
    });
    appendAction(grandchild.id, {
      id: "a3",
      toolName: "Bash",
      argsLabel: "ls",
      running: true,
      ts: 3,
    });
    appendAction(grandchild.id, {
      id: "a4",
      toolName: "Read",
      argsLabel: "f",
      running: false,
      ts: 4,
    });

    const tasks = list();
    const progress = aggregateSubtreeProgress(parent.id, tasks);

    expect(progress.inputTokens).toBe(100 + 200 + 300);
    expect(progress.outputTokens).toBe(10 + 20 + 30);
    expect(progress.tokenCount).toBe(660);
    expect(progress.toolUses).toBe(4);

    const childOnly = aggregateSubtreeProgress(child.id, tasks);
    expect(childOnly.tokenCount).toBe(200 + 20 + 300 + 30);
    expect(childOnly.toolUses).toBe(3);

    const siblingOnly = aggregateSubtreeProgress(sibling.id, tasks);
    expect(siblingOnly.tokenCount).toBe(999 + 9);
    expect(siblingOnly.toolUses).toBe(0);
  });

  test("counts the latest request's context plus every request's output, and nothing a shell does", () => {
    const agent = startTask({ parentToolCallId: "p0", agentName: "Agent", isBackgrounded: true });
    const usage = (contextTokens: number, outputTokens: number, isSnapshot?: true): ForkEvent => ({
      kind: "fork_usage",
      forkId: "f1",
      inputTokens: contextTokens - 1_000,
      cacheReadInputTokens: 1_000,
      outputTokens,
      ...(isSnapshot ? { isSnapshot } : {}),
    });
    routeForkEventToTask(agent.id, usage(30_000, 1, true));
    routeForkEventToTask(agent.id, usage(30_000, 40));
    routeForkEventToTask(agent.id, usage(60_000, 1, true));
    routeForkEventToTask(agent.id, usage(60_000, 40));
    const settled = aggregateSubtreeProgress(agent.id, list()).tokenCount;
    expect(settled).toBe(60_000 + 40 + 40);

    routeForkEventToTask(agent.id, {
      kind: "fork_tool_dispatch_start",
      forkId: "f1",
      toolCallId: "t-sleep",
      toolName: "Bash",
      input: { command: "sleep 45" },
    });
    startShellTask({
      shellId: "shell-sleep",
      command: "sleep 45",
      parentToolCallId: "t-sleep",
      ownerId: agent.id,
    });
    appendShellOutput("shell-sleep", "still sleeping\n");

    expect(aggregateSubtreeProgress(agent.id, list()).tokenCount).toBe(settled);
  });
});

describe("resolveTaskIdForForkEvent + routeForkEventToTask", () => {
  test("routes nested tool events onto the grandchild row via childTaskIdMap", () => {
    const parent = startTask({
      parentToolCallId: "p0",
      agentName: "Parent",
      isBackgrounded: true,
    });
    const grandchild = startTask({
      parentToolCallId: "tool-gc",
      parentTaskId: parent.id,
      agentName: "Grandchild",
      isBackgrounded: true,
    });
    const map = new Map<string, string>([["tool-gc", grandchild.id]]);

    const startEvent: ForkEvent = {
      kind: "fork_tool_dispatch_start",
      forkId: "f1",
      toolCallId: "t1",
      toolName: "Bash",
      input: { command: "echo hi" },
      parentToolCallId: "tool-gc",
    };
    const resolved = resolveTaskIdForForkEvent(startEvent, parent.id, map);
    expect(resolved).toBe(grandchild.id);
    routeForkEventToTask(resolved, startEvent);

    const usageEvent: ForkEvent = {
      kind: "fork_usage",
      forkId: "f1",
      inputTokens: 50,
      outputTokens: 5,
      parentToolCallId: "tool-gc",
    };
    routeForkEventToTask(resolveTaskIdForForkEvent(usageEvent, parent.id, map), usageEvent);

    const updated = get(grandchild.id);
    expect(updated?.actions).toHaveLength(1);
    expect(updated?.actions[0]?.toolName).toBe("Bash");
    expect(updated?.inputTokens).toBe(50);
    expect(updated?.outputTokens).toBe(5);

    const parentTask = get(parent.id);
    expect(parentTask?.actions).toHaveLength(0);
    expect(parentTask?.inputTokens).toBe(0);
  });

  test("falls back to the parent id when the map has no entry", () => {
    const event: ForkEvent = {
      kind: "fork_tool_dispatch_start",
      forkId: "f1",
      toolCallId: "t1",
      toolName: "Read",
      input: { file_path: "a.ts" },
      parentToolCallId: "missing",
    };
    expect(resolveTaskIdForForkEvent(event, "parent-id", new Map())).toBe("parent-id");
    expect(resolveTaskIdForForkEvent(event, "parent-id", undefined)).toBe("parent-id");
  });
});

describe("ensureChildTaskIdMap", () => {
  test("creates a map on ctx when missing and reuses it on later calls", () => {
    const ctx = {} as RequestContext;
    const first = ensureChildTaskIdMap(ctx);
    first.set("a", "b");
    const second = ensureChildTaskIdMap(ctx);
    expect(second).toBe(first);
    expect(second.get("a")).toBe("b");
  });
});
