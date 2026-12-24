import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearInboxes, registerMainAgent } from "@/engine/agents/inbox.ts";
import {
  register as registerAgentDef,
  replaceSnapshot as restoreAgentDefs,
  snapshot as snapshotAgentDefs,
} from "@/engine/agents/registry.ts";
import {
  clear as clearBackgroundTasks,
  completeTask,
  get as getBackgroundTask,
  list as listBackgroundTasks,
  removeTask,
  resetEmitThrottleForTests,
  setForkId,
  startTask,
  subscribeCompletion,
} from "@/engine/background/tasks/background.ts";
import * as bgControllers from "@/engine/background/tasks/background-controllers.ts";
import { buildPanelTree } from "@/engine/background/tasks/panel-tree.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { Agent } from "@/engine/queue/index.ts";
import type { EmitItem } from "@/engine/queue/priority.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runForkLoopExternal } from "../fork/loop.ts";
import { clearForkLifecyclesForTests, resumeForkWithMessage } from "../lifecycle.ts";
import { resumeViewedAgent } from "../view-input.ts";

const requestContexts: RequestContext[] = [];

function registerAnsweringProvider(providerId: RequestContext["provider"]): void {
  providers.register({
    id: providerId,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: (ctx: RequestContext, _messages: Message[]) => {
      requestContexts.push(ctx);
      return {};
    },
    startStreamAttempt: () => ({
      events: (async function* () {
        yield {
          kind: "text_delta",
          text: "Finished the assigned file with enough detail to end this turn without an expansion request.",
        };
        yield { kind: "message_stop", stop_reason: "stop" };
      })(),
      abort: () => {},
    }),
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
}

function completionForGeneration(taskId: string, generation: number): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = subscribeCompletion((completed) => {
      if (completed.id !== taskId || completed.runGeneration !== generation) return;
      unsubscribe();
      resolve();
    });
  });
}

function notificationsFor(items: readonly EmitItem[], taskId: string): EmitItem[] {
  return items.filter(
    (item) =>
      item.payload.kind === "task_notification_xml" &&
      item.payload.text.includes(`<task-id>${taskId}</task-id>`),
  );
}

interface NestedFixture {
  cwd: string;
  parentId: string;
  childId: string;
  parentCtx: RequestContext;
  mainCtx: RequestContext;
  releaseParentOwner: () => void;
}

// Main launched a parent agent; the parent's loop is alive (it owns its
// notifications) and spawned one child that has already answered once.
async function parentWithAnsweredChild(label: string): Promise<NestedFixture> {
  const cwd = mkdtempSync(join(tmpdir(), "nested-resume-owner-"));
  const sessionId = `nested-resume-${label}`;
  const providerId = `nested-resume-${label}` as RequestContext["provider"];
  registerAnsweringProvider(providerId);
  registerMainAgent(sessionId);
  const base: RequestContext = {
    provider: providerId,
    model: "test-model",
    effort: null,
    permissionMode: "default",
    cwd,
    sessionId,
  };
  const parent = startTask({
    parentToolCallId: "main-agent-call",
    agentName: "coordinator",
    cwd,
    sessionId,
    isBackgrounded: true,
  });
  const releaseParentOwner = emitQueue.registerOwner(parent.id);
  const child = startTask({
    parentToolCallId: "parent-agent-call",
    parentTaskId: parent.id,
    spawnDepth: 2,
    ownerId: parent.id,
    agentName: "translator",
    agentId: "general-purpose",
    cwd,
    sessionId,
    isBackgrounded: true,
    lifecycleMode: "detached",
  });
  setForkId(child.id, child.id);
  const parentCtx: RequestContext = {
    ...base,
    bgTaskId: parent.id,
    agentId: parent.id,
    agentOwnerId: parent.id,
  };
  // The parent spawns the child from its own context, pointed at the child's row.
  const first = await runForkLoopExternal({
    ctx: { ...parentCtx, bgTaskId: child.id },
    name: "translator",
    body: "Translate the assigned file.",
    allowSet: null,
    prompt: "Translate one file.",
    forkId: child.id,
    agentId: "general-purpose",
  });
  completeTask(child.id, { content: first.output, isError: first.isError });
  expect(notificationsFor(emitQueue.takeForOwner(parent.id), child.id)).toHaveLength(1);
  return {
    cwd,
    parentId: parent.id,
    childId: child.id,
    parentCtx,
    mainCtx: base,
    releaseParentOwner,
  };
}

afterEach(() => {
  clearInboxes();
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  bgControllers._resetForTests();
  clearForkLifecyclesForTests();
  emitQueue._resetForTests();
  requestContexts.length = 0;
});

describe("a resumed nested agent", () => {
  test.each([
    "still in memory",
    "evicted from memory",
  ] as const)("its parent resumed reports only to that parent when its finished record is %s", async (record) => {
    const fixture = await parentWithAnsweredChild(record.replaceAll(" ", "-"));
    try {
      if (record === "evicted from memory") expect(removeTask(fixture.childId)).toBe(true);

      const finished = completionForGeneration(fixture.childId, 1);
      expect(
        await resumeForkWithMessage(fixture.childId, "Also rename the file.", fixture.parentCtx),
      ).toMatchObject({ delivered: true, resumed: true });
      await finished;

      const queued = notificationsFor(emitQueue.peek(), fixture.childId);
      expect(queued.map((item) => [item.ownerId, item.target])).toEqual([
        [fixture.parentId, "inventory"],
      ]);
      const mainDrain = emitQueue.drainForBoundary("turn_start");
      expect(mainDrain.notifications).toEqual([]);
      expect(mainDrain.llmBlocks).toEqual([]);
      expect(
        notificationsFor(emitQueue.takeForOwner(fixture.parentId), fixture.childId),
      ).toHaveLength(1);
    } finally {
      fixture.releaseParentOwner();
      removeScratch(fixture.cwd);
    }
  });

  test("stays behind its parent's row in the strip after a resume from its sidecar", async () => {
    const fixture = await parentWithAnsweredChild("strip");
    try {
      expect(removeTask(fixture.childId)).toBe(true);
      const finished = completionForGeneration(fixture.childId, 1);
      await resumeForkWithMessage(fixture.childId, "Also rename the file.", fixture.parentCtx);
      await finished;

      const restored = getBackgroundTask(fixture.childId);
      expect(restored?.ownerId).toBe(fixture.parentId);
      expect(restored?.parentTaskId).toBe(fixture.parentId);
      const agents = listBackgroundTasks().filter((task) => task.kind === "agent");
      const mainView = buildPanelTree(agents, undefined).orderedVisibleNodes;
      expect(mainView.map((node) => node.task.id)).toEqual([fixture.parentId]);
      const parentView = buildPanelTree(agents, fixture.parentId).orderedVisibleNodes;
      expect(parentView.map((node) => [node.task.id, node.depth])).toEqual([
        [fixture.parentId, 1],
        [fixture.childId, 2],
      ]);
    } finally {
      fixture.releaseParentOwner();
      removeScratch(fixture.cwd);
    }
  });

  test.each([
    "still in memory",
    "evicted from memory",
  ] as const)("goes to main once its parent has ended, and shows in main's strip once the parent's row is gone, when the parent's record is %s at the resume", async (record) => {
    const fixture = await parentWithAnsweredChild(`orphan-${record.replaceAll(" ", "-")}`);
    try {
      expect(removeTask(fixture.childId)).toBe(true);
      fixture.releaseParentOwner();
      completeTask(fixture.parentId, { content: "<parent answer>", isError: false });
      if (record === "evicted from memory") expect(removeTask(fixture.parentId)).toBe(true);
      const finished = completionForGeneration(fixture.childId, 1);
      await resumeForkWithMessage(fixture.childId, "Also rename the file.", fixture.mainCtx);

      const running = getBackgroundTask(fixture.childId);
      expect(running?.status).toBe("running");
      expect(running?.ownerId).toBeUndefined();
      expect(running?.parentTaskId).toBe(fixture.parentId);
      if (record === "still in memory") expect(removeTask(fixture.parentId)).toBe(true);
      const agents = listBackgroundTasks().filter((task) => task.kind === "agent");
      const mainView = buildPanelTree(agents, undefined).orderedVisibleNodes;
      expect(mainView.filter((node) => node.task.id === fixture.childId)).toMatchObject([
        { depth: 1, visibleParentId: undefined },
      ]);
      await finished;

      const queued = notificationsFor(emitQueue.peek(), fixture.childId);
      expect(queued.map((item) => item.target)).toEqual(["both"]);
    } finally {
      removeScratch(fixture.cwd);
    }
  });

  test("keeps its parent's address when the user resumes it from its own view", async () => {
    const fixture = await parentWithAnsweredChild("viewed");
    const agentDefs = snapshotAgentDefs();
    registerAgentDef({
      id: "general-purpose",
      name: "Generalist",
      description: "Translates files.",
      body: "Translate the assigned file.",
      tools: null,
      disallowedTools: null,
      model: {},
      background: false,
      scope: "builtin",
    });
    try {
      const child = getBackgroundTask(fixture.childId);
      if (child === undefined) throw new Error("missing child row");
      const main = fixture.mainCtx;
      const agent = {
        deps: {
          session: { id: main.sessionId, cwd: main.cwd },
          broker: { read: () => main },
          config: {},
        },
      } as unknown as Agent;
      const finished = completionForGeneration(fixture.childId, 1);
      const resumed = await resumeViewedAgent({
        task: child,
        sessionId: main.sessionId,
        cwd: main.cwd,
        text: "Also rename the file.",
        blocks: [{ type: "text", text: "Also rename the file." }],
        agent,
        eventSink: () => {},
      });
      expect(resumed).toBe(true);
      await finished;

      expect(requestContexts.at(-1)?.parentAgentOwnerId).toBe(fixture.parentId);
      const queued = notificationsFor(emitQueue.peek(), fixture.childId);
      expect(queued.map((item) => [item.ownerId, item.target])).toEqual([
        [fixture.parentId, "inventory"],
      ]);
    } finally {
      restoreAgentDefs(agentDefs);
      fixture.releaseParentOwner();
      removeScratch(fixture.cwd);
    }
  });
});
