import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import { launchDetachedFork } from "@/engine/background/subagents/fork/detached.ts";
import {
  hasOwnedWorkAwaitingAnswer,
  runForkLoopInContext,
} from "@/engine/background/subagents/fork/loop-runner.ts";
import { SHORT_RETURN_REPROMPT_MESSAGE } from "@/engine/background/subagents/fork/return-quality.ts";
import {
  clearAgentSteers,
  queueAgentSteer,
  resetSteerEmitThrottleForTests,
} from "@/engine/background/subagents/fork/steering.ts";
import type { ForkSpec } from "@/engine/background/subagents/fork/types.ts";
import {
  STRUCTURED_OUTPUT_NUDGE_MESSAGE,
  STRUCTURED_OUTPUT_TOOL_NAME,
} from "@/engine/background/subagents/structured-output.ts";
import {
  answerParkedTask,
  clear as clearBackgroundTasks,
  completeTask,
  get as getBackgroundTask,
  resetEmitThrottleForTests,
  setTaskParked,
  startShellTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import {
  enrollWorkflowTask,
  resetWorkflowTasksForTests,
  updateWorkflowTask,
} from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const PROVIDER_ID = "fork-return-nudges" as RequestContext["provider"];
const LONG_REPORT =
  "Final deliverable: all child agents completed their assigned checks, every file parsed cleanly, and the combined verification results are summarized in full here.";
const OUTPUT_SCHEMA = {
  type: "object",
  properties: { status: { type: "string" } },
  required: ["status"],
};

type ScriptedTurn = {
  events: ProviderEvent[];
  onStart?: () => void;
};

function reply(text: string, onStart?: () => void): ScriptedTurn {
  return {
    events: [
      { kind: "message_start" },
      { kind: "text_delta", text },
      { kind: "message_stop", stop_reason: "stop" },
    ],
    ...(onStart ? { onStart } : {}),
  };
}

function structuredCall(input: Record<string, unknown>, id = "so_1"): ScriptedTurn {
  return {
    events: [
      { kind: "message_start" },
      {
        kind: "tool_call_complete",
        id,
        name: STRUCTURED_OUTPUT_TOOL_NAME,
        input,
      },
      { kind: "message_stop", stop_reason: "tool_calls" },
    ],
  };
}

function registerScriptedProvider(turns: ScriptedTurn[]): { requests: Message[][] } {
  const requests: Message[][] = [];
  let turnIndex = 0;
  providers.register({
    id: PROVIDER_ID,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: (_ctx: RequestContext, messages: Message[]) => {
      requests.push(structuredClone(messages));
      return {};
    },
    startStreamAttempt: () => {
      const current = turns[Math.min(turnIndex, turns.length - 1)] ?? reply(LONG_REPORT);
      turnIndex += 1;
      return {
        events: (async function* () {
          current.onStart?.();
          for (const event of current.events) yield event;
        })(),
        abort: () => {},
      };
    },
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
  return { requests };
}

function userTexts(messages: Message[]): string[] {
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    );
}

function allUserTexts(requests: Message[][]): string[] {
  return requests.flatMap(userTexts);
}

function agentNotifications(taskId: string): string[] {
  return emitQueue
    .peek()
    .flatMap((item) =>
      item.payload.kind === "task_notification_xml" &&
      item.payload.text.includes(`<task-id>${taskId}</task-id>`)
        ? [item.payload.text]
        : [],
    );
}

async function waitFor(check: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(10);
  }
  return check();
}

function runningWorkflow(id: string, ownerId: string): WorkflowTaskLifecycle {
  return {
    id,
    type: "local_workflow",
    status: "running",
    parentToolCallId: `tool-${id}`,
    workflowRunId: `run-${id}`,
    cwd: "/tmp",
    sessionId: "session-return-nudges",
    workflowName: "nested-workflow",
    description: "nested workflow",
    ownerId,
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: Date.now(),
    abortController: new AbortController(),
  };
}

describe("fork return-quality and structured-output nudges with owned work", () => {
  let dir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const steerForkIds: string[] = [];

  function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
    return {
      provider: PROVIDER_ID,
      model: "scripted",
      effort: null,
      permissionMode: "yolo",
      sessionId: `return-nudges-${crypto.randomUUID()}`,
      cwd: dir,
      ...overrides,
    };
  }

  function makeSpec(ctx: RequestContext, overrides: Partial<ForkSpec> = {}): ForkSpec {
    return {
      ctx,
      name: "coordinator",
      body: "Coordinate child agents and report the combined results.",
      allowSet: new Set(),
      prompt: "Run the checks.",
      agentId: "general-purpose",
      ...overrides,
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fork-return-nudges-"));
    for (const name of [
      "OTHERSIDE_EPHEMERAL_SESSIONS_DIR",
      "OTHERSIDE_CONFIG_DIR",
      "MAX_STRUCTURED_OUTPUT_RETRIES",
    ]) {
      savedEnv[name] = process.env[name];
    }
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(dir, "sessions");
    process.env.OTHERSIDE_CONFIG_DIR = join(dir, "config");
    emitQueue._resetForTests();
    clearBackgroundTasks();
    resetWorkflowTasksForTests();
    resetSteerEmitThrottleForTests();
  });

  afterEach(() => {
    providers.removeOverride(PROVIDER_ID);
    for (const forkId of steerForkIds.splice(0)) clearAgentSteers(forkId);
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    emitQueue._resetForTests();
    clearBackgroundTasks();
    resetEmitThrottleForTests();
    resetWorkflowTasksForTests();
    resetSteerEmitThrottleForTests();
    removeScratch(dir);
  });

  test("does not reprompt short interim status while child agents still run, but still catches a short final answer", async () => {
    const parentTask = startTask({
      parentToolCallId: "tool-parent",
      agentName: "coordinator",
      isBackgrounded: true,
    });
    const ownedForkId = parentTask.id;
    steerForkIds.push(ownedForkId);
    const child1 = startTask({
      parentToolCallId: "tool-child-1",
      agentName: "worker-1",
      ownerId: ownedForkId,
      isBackgrounded: true,
    });
    const child2 = startTask({
      parentToolCallId: "tool-child-2",
      agentName: "worker-2",
      ownerId: ownedForkId,
      isBackgrounded: true,
    });

    const { requests } = registerScriptedProvider([
      reply("code_action_diff.go validated (PARSE_OK). Waiting on remaining agents."),
      reply("Second file validated. Waiting on the final agent."),
      reply("Done."),
      reply(LONG_REPORT),
    ]);

    const run = runForkLoopExternal(
      makeSpec(makeCtx({ bgTaskId: ownedForkId }), { forkId: ownedForkId }),
    );

    expect(await waitFor(() => getBackgroundTask(ownedForkId)?.parkedAt !== undefined)).toBe(true);
    expect(getBackgroundTask(ownedForkId)?.answeredAt).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);

    completeTask(child1.id, { content: "worker 1 ok", isError: false });

    expect(
      await waitFor(
        () => requests.length === 2 && getBackgroundTask(ownedForkId)?.parkedAt !== undefined,
      ),
    ).toBe(true);
    expect(getBackgroundTask(ownedForkId)?.answeredAt).toBeUndefined();
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);

    completeTask(child2.id, { content: "worker 2 ok", isError: false });

    const result = await run;
    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_REPORT);
    expect(requests).toHaveLength(4);
    expect(userTexts(requests[3] ?? [])).toContain(SHORT_RETURN_REPROMPT_MESSAGE);
  });

  test("skips short-reply nudge when a child completion notification is already pending", async () => {
    const forkId = "fork-pending-notice";
    const child = startTask({
      parentToolCallId: "tool-race-child",
      agentName: "worker-race",
      ownerId: forkId,
      isBackgrounded: true,
    });

    const { requests } = registerScriptedProvider([
      reply("Waiting on worker-race.", () => {
        // Child finishes while the parent is streaming its interim reply, so no
        // child is still running at turn end, only the unread notification.
        completeTask(child.id, { content: "race worker done", isError: false });
      }),
      reply(LONG_REPORT),
    ]);

    const result = await runForkLoopExternal(makeSpec(makeCtx(), { forkId }));

    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_REPORT);
    expect(requests).toHaveLength(2);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);
    expect(userTexts(requests[1] ?? []).some((text) => text.includes("race worker done"))).toBe(
      true,
    );
  });

  test("delivers queued steer without nudging, and preserves notification-before-steer order when both arrive", async () => {
    const forkId = "fork-steer-and-notice";
    steerForkIds.push(forkId);
    const child = startTask({
      parentToolCallId: "tool-both-child",
      agentName: "worker-both",
      ownerId: forkId,
      isBackgrounded: true,
    });

    const { requests } = registerScriptedProvider([
      reply("Checking...", () => {
        queueAgentSteer(forkId, {
          text: "Also verify the imports.",
          blocks: [{ type: "text", text: "Also verify the imports." }],
        });
        completeTask(child.id, { content: "child finished payload", isError: false });
      }),
      reply("Still checking...", () => {
        queueAgentSteer(forkId, {
          text: "Now write the report.",
          blocks: [{ type: "text", text: "Now write the report." }],
        });
      }),
      reply(LONG_REPORT),
    ]);

    const result = await runForkLoopExternal(makeSpec(makeCtx(), { forkId }));

    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_REPORT);
    expect(requests).toHaveLength(3);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);

    const turn1Users = userTexts(requests[1] ?? []);
    const noticeIdx = turn1Users.findIndex((text) => text.includes("child finished payload"));
    const steerIdx = turn1Users.findIndex((text) => text.includes("Also verify the imports."));
    expect(noticeIdx).toBeGreaterThanOrEqual(0);
    expect(steerIdx).toBeGreaterThan(noticeIdx);

    expect(
      userTexts(requests[2] ?? []).some((text) => text.includes("Now write the report.")),
    ).toBe(true);
  });

  test("does not nudge StructuredOutput or spend retries while child agents or workflows still run", async () => {
    process.env.MAX_STRUCTURED_OUTPUT_RETRIES = "1";
    const parentTask = startTask({
      parentToolCallId: "tool-schema-parent",
      agentName: "schema-coordinator",
      isBackgrounded: true,
    });
    const forkId = parentTask.id;
    const child = startTask({
      parentToolCallId: "tool-schema-child",
      agentName: "schema-worker",
      ownerId: forkId,
      isBackgrounded: true,
    });
    enrollWorkflowTask(runningWorkflow("wf-schema-child", forkId));

    const { requests } = registerScriptedProvider([
      reply("Waiting for child and workflow."),
      reply("Child finished; waiting for workflow."),
      reply("Everything looks clean without calling the tool yet."),
      structuredCall({ status: "ok" }),
    ]);

    const run = runForkLoopExternal(
      makeSpec(makeCtx({ bgTaskId: forkId }), {
        forkId,
        outputSchema: OUTPUT_SCHEMA,
      }),
    );

    expect(await waitFor(() => getBackgroundTask(forkId)?.parkedAt !== undefined)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(allUserTexts(requests)).not.toContain(STRUCTURED_OUTPUT_NUDGE_MESSAGE);

    completeTask(child.id, { content: "schema worker ok", isError: false });

    expect(
      await waitFor(
        () => requests.length === 2 && getBackgroundTask(forkId)?.parkedAt !== undefined,
      ),
    ).toBe(true);
    expect(allUserTexts(requests)).not.toContain(STRUCTURED_OUTPUT_NUDGE_MESSAGE);

    updateWorkflowTask("wf-schema-child", { status: "completed" });
    emitQueue.emitForCompletion({
      class: "deferred_output",
      ownerId: forkId,
      isSubagentOwned: true,
      payload: {
        kind: "task_notification_xml",
        text: "<task-notification><task-id>wf-schema-child</task-id><status>completed</status></task-notification>",
      },
    });

    const result = await run;
    expect(result.isError).toBe(false);
    expect(result.structured).toEqual({ status: "ok" });
    expect(requests).toHaveLength(4);
    expect(userTexts(requests[3] ?? [])).toContain(STRUCTURED_OUTPUT_NUDGE_MESSAGE);
  });

  test("still reprompts a detached background agent before answerParkedTask when only its own shell runs", async () => {
    const { requests } = registerScriptedProvider([
      reply("Started."),
      reply(LONG_REPORT),
      reply(
        "Background preview server stopped cleanly and all temporary resources have been released.",
      ),
    ]);

    const ctx = makeCtx();
    let shellId = "";
    const { agentId } = launchDetachedFork({
      name: "worker",
      agentId: "general-purpose",
      description: "Serve preview",
      prompt: "Start the server.",
      parentToolCallId: "tool-detached-shell",
      ctx,
      run: (runCtx, forkId) => {
        const shell = startShellTask({
          shellId: `shell-${forkId}`,
          command: "yarn dev",
          parentToolCallId: "tool-shell-bg",
          ownerId: forkId,
          startedAt: Date.now(),
        });
        shellId = shell.id;
        return runForkLoopExternal(makeSpec(runCtx, { forkId }));
      },
    });

    expect(await waitFor(() => agentNotifications(agentId).length === 1)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(userTexts(requests[1] ?? [])).toContain(SHORT_RETURN_REPROMPT_MESSAGE);
    expect(agentNotifications(agentId)[0]).toContain(LONG_REPORT);
    expect(getBackgroundTask(agentId)?.answeredAt).toBeDefined();

    completeTask(shellId, { content: "shell exited", isError: false });
    expect(await waitFor(() => getBackgroundTask(agentId)?.status === "completed")).toBe(true);
  });

  test("does not reprompt a linked agent parked on an already-answered child, unless structured output is required", async () => {
    const linkedTask = startTask({
      parentToolCallId: "tool-linked-parent",
      agentName: "linked-parent",
      lifecycleMode: "linked",
    });
    const child = startTask({
      parentToolCallId: "tool-answered-child",
      agentName: "bg-child",
      ownerId: linkedTask.id,
      isBackgrounded: true,
    });
    setTaskParked(child.id, true);
    answerParkedTask(child.id, "Preview server running.");
    // Clear the prior parked answer so only the still-running child holds the parent parked.
    emitQueue._resetForTests();

    const { requests } = registerScriptedProvider([
      reply("Noted; waiting for bg-child to exit."),
      reply(LONG_REPORT),
    ]);

    const run = runForkLoopExternal(
      makeSpec(makeCtx({ bgTaskId: linkedTask.id }), { forkId: linkedTask.id }),
    );

    expect(await waitFor(() => getBackgroundTask(linkedTask.id)?.parkedAt !== undefined)).toBe(
      true,
    );
    expect(requests).toHaveLength(1);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);

    setTaskParked(child.id, false);
    completeTask(child.id, { content: "bg-child exited", isError: false });
    const result = await run;
    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_REPORT);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);
  });

  test("nudges a schema-bound linked agent once its child has already answered instead of hanging on the child shell", async () => {
    const linkedTask = startTask({
      parentToolCallId: "tool-linked-schema",
      agentName: "linked-schema-parent",
      lifecycleMode: "linked",
    });
    const child = startTask({
      parentToolCallId: "tool-answered-schema-child",
      agentName: "bg-child-schema",
      ownerId: linkedTask.id,
      isBackgrounded: true,
    });
    setTaskParked(child.id, true);
    answerParkedTask(child.id, "Preview server running.");
    emitQueue._resetForTests();

    const { requests } = registerScriptedProvider([
      reply("Preview server is running."),
      structuredCall({ status: "running" }),
    ]);

    const result = await runForkLoopExternal(
      makeSpec(makeCtx({ bgTaskId: linkedTask.id }), {
        forkId: linkedTask.id,
        outputSchema: OUTPUT_SCHEMA,
      }),
    );

    expect(result.isError).toBe(false);
    expect(result.structured).toEqual({ status: "running" });
    expect(requests).toHaveLength(2);
    expect(userTexts(requests[1] ?? [])).toContain(STRUCTURED_OUTPUT_NUDGE_MESSAGE);
  });

  test("preserves maxTurns owned-completion grace when turn 0 replies with a short waiting message", async () => {
    const parentTask = startTask({
      parentToolCallId: "tool-maxturns-parent",
      agentName: "maxturns-parent",
      isBackgrounded: true,
    });
    const forkId = parentTask.id;
    const releaseOwner = emitQueue.registerOwner(forkId);
    const child = startTask({
      parentToolCallId: "tool-maxturns-child",
      agentName: "maxturns-worker",
      ownerId: forkId,
      isBackgrounded: true,
    });

    const { requests } = registerScriptedProvider([
      reply("Waiting on maxturns-worker."),
      reply(LONG_REPORT),
    ]);

    const ctx = makeCtx({ bgTaskId: forkId });
    try {
      const run = runForkLoopInContext(makeSpec(ctx, { maxTurns: 1 }), forkId, ctx);

      expect(await waitFor(() => getBackgroundTask(forkId)?.parkedAt !== undefined)).toBe(true);
      completeTask(child.id, { content: "worker payload", isError: false });

      const result = await run;
      expect(result.isError).toBe(false);
      expect(result.output).toBe(LONG_REPORT);
      expect(requests).toHaveLength(2);
      expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);
    } finally {
      releaseOwner();
    }
  });

  test("keeps parking at maxTurns boundary when a steer arrives before the child finishes", async () => {
    const parentTask = startTask({
      parentToolCallId: "tool-maxturns-steer-parent",
      agentName: "maxturns-steer-parent",
      isBackgrounded: true,
    });
    const forkId = parentTask.id;
    steerForkIds.push(forkId);
    const child = startTask({
      parentToolCallId: "tool-maxturns-steer-child",
      agentName: "maxturns-steer-worker",
      ownerId: forkId,
      isBackgrounded: true,
    });

    const { requests } = registerScriptedProvider([
      reply("Waiting on worker."),
      reply(LONG_REPORT),
    ]);

    const run = runForkLoopExternal(
      makeSpec(makeCtx({ bgTaskId: forkId }), { forkId, maxTurns: 1 }),
    );

    expect(await waitFor(() => getBackgroundTask(forkId)?.parkedAt !== undefined)).toBe(true);
    queueAgentSteer(forkId, {
      text: "Include the version too.",
      blocks: [{ type: "text", text: "Include the version too." }],
    });
    await Bun.sleep(30);
    // The steer must not break the park early at maxTurns while the child still runs.
    expect(getBackgroundTask(forkId)?.parkedAt).toBeDefined();
    expect(requests).toHaveLength(1);

    completeTask(child.id, { content: "worker done", isError: false });

    const result = await run;
    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_REPORT);
    expect(requests).toHaveLength(2);
    const graceUsers = userTexts(requests[1] ?? []);
    expect(graceUsers.some((text) => text.includes("worker done"))).toBe(true);
    expect(graceUsers.some((text) => text.includes("Include the version too."))).toBe(true);
  });

  test("answers and parks on an owned shell at maxTurns without pushing a phantom short-reply nudge", async () => {
    const { requests } = registerScriptedProvider([reply("Started."), reply(LONG_REPORT)]);

    const ctx = makeCtx();
    let shellId = "";
    const { agentId } = launchDetachedFork({
      name: "worker",
      agentId: "general-purpose",
      description: "Serve preview at maxTurns",
      prompt: "Start the server.",
      parentToolCallId: "tool-maxturns-shell",
      ctx,
      run: (runCtx, forkId) => {
        const shell = startShellTask({
          shellId: `shell-${forkId}`,
          command: "yarn dev",
          parentToolCallId: "tool-maxturns-shell-bg",
          ownerId: forkId,
          startedAt: Date.now(),
        });
        shellId = shell.id;
        return runForkLoopExternal(makeSpec(runCtx, { forkId, maxTurns: 1 }));
      },
    });

    expect(await waitFor(() => agentNotifications(agentId).length === 1)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(getBackgroundTask(agentId)?.answeredAt).toBeDefined();
    expect(getBackgroundTask(shellId)?.status).toBe("running");

    completeTask(shellId, { content: "shell exited", isError: false });
    expect(await waitFor(() => getBackgroundTask(agentId)?.status === "completed")).toBe(true);
    expect(requests).toHaveLength(2);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);
  });

  test("treats an already-answered parked child with a pending steer as awaiting a new answer immediately", async () => {
    const parentTask = startTask({
      parentToolCallId: "tool-steered-child-parent",
      agentName: "coordinator",
      isBackgrounded: true,
    });
    const child = startTask({
      parentToolCallId: "tool-steered-child",
      agentName: "worker-child",
      ownerId: parentTask.id,
      isBackgrounded: true,
    });
    steerForkIds.push(child.id);
    setTaskParked(child.id, true);
    answerParkedTask(child.id, "Initial answer.");
    emitQueue._resetForTests();

    expect(hasOwnedWorkAwaitingAnswer(parentTask.id)).toBe(false);

    // Queue a steer for the child without unparking it yet (simulating the 250ms steer throttle window).
    queueAgentSteer(child.id, {
      text: "Check port 3001 as well.",
      blocks: [{ type: "text", text: "Check port 3001 as well." }],
    });
    expect(hasOwnedWorkAwaitingAnswer(parentTask.id)).toBe(true);

    const { requests } = registerScriptedProvider([
      reply("Sent follow-up to worker-child, waiting."),
      reply(LONG_REPORT),
    ]);

    const run = runForkLoopExternal(
      makeSpec(makeCtx({ bgTaskId: parentTask.id }), { forkId: parentTask.id }),
    );

    expect(await waitFor(() => getBackgroundTask(parentTask.id)?.parkedAt !== undefined)).toBe(
      true,
    );
    expect(getBackgroundTask(parentTask.id)?.answeredAt).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);

    clearAgentSteers(child.id);
    setTaskParked(child.id, false);
    completeTask(child.id, { content: "Follow-up answer on port 3001.", isError: false });

    const result = await run;
    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_REPORT);
    expect(requests).toHaveLength(2);
    expect(allUserTexts(requests)).not.toContain(SHORT_RETURN_REPROMPT_MESSAGE);
  });
});
