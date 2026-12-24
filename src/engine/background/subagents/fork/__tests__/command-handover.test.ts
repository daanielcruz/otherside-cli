import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import {
  setCommandWaitLimitForTests,
  waitForRunRelease,
} from "@/engine/background/subagents/fork/command-handover.ts";
import { launchDetachedFork } from "@/engine/background/subagents/fork/detached.ts";
import { clearAgentSteers, queueAgentSteer } from "@/engine/background/subagents/fork/steering.ts";
import {
  clear as clearBackgroundTasks,
  completeTask,
  get as getBackgroundTask,
  listRunning,
  setTaskOwner,
  startTask,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import {
  enrollWorkflowTask,
  getWorkflowTask,
  killWorkflowTask,
  pauseWorkflowTask,
  resetWorkflowTasksForTests,
} from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { loadSubagentTranscript } from "@/engine/session/transcript/subagent-transcript.ts";
import { killBackground, killShellsForOwner, SHELLS } from "@/engine/tools/builtins/background.ts";
import { Bash } from "@/engine/tools/builtins/bash.ts";
import { listProcessGroups, stopAllProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const PROVIDER_ID = "command-handover" as RequestContext["provider"];
const REPORT =
  "Report: every part of the work is finished and verified, and the results are summarized in full in this message for the caller.";
const LIMIT_MS = 400;

type Reply = (messages: Message[]) => ProviderEvent[];

const says =
  (text: string): Reply =>
  () => [
    { kind: "message_start" },
    { kind: "text_delta", text },
    { kind: "message_stop", stop_reason: "stop" },
  ];

const calls =
  (name: string, input: (messages: Message[]) => Record<string, unknown>): Reply =>
  (messages) => [
    { kind: "message_start" },
    { kind: "tool_call_complete", id: `call-${crypto.randomUUID()}`, name, input: input(messages) },
    { kind: "message_stop", stop_reason: "tool_calls" },
  ];

function texts(messages: Message[]): string[] {
  return messages.flatMap((message) =>
    message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
  );
}

function scriptedProvider(replies: Reply[]): Message[][] {
  const requests: Message[][] = [];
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
      const messages = requests.at(-1) ?? [];
      const reply = replies[Math.min(requests.length, replies.length) - 1];
      return {
        events: (async function* () {
          for (const event of reply?.(messages) ?? []) yield event;
        })(),
        abort: () => {},
      };
    },
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
  return requests;
}

function notices(taskId: string): string[] {
  return emitQueue
    .peek()
    .flatMap((item) =>
      item.payload.kind === "task_notification_xml" &&
      item.payload.text.includes(`<task-id>${taskId}</task-id>`)
        ? [item.payload.text]
        : [],
    );
}

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(20);
  }
  return check();
}

const runCommand = (command: string): Reply =>
  calls("Bash", () => ({ command, run_in_background: true, dangerouslyDisableSandbox: true }));

let dir: string;
let agents: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function launch(options: { callerId?: string; isolation?: "worktree" } = {}): string {
  const { agentId } = launchDetachedFork({
    name: "worker",
    agentId: "general-purpose",
    description: "Check the build",
    prompt: "Check the build.",
    parentToolCallId: "tool-launch",
    ctx: {
      provider: PROVIDER_ID,
      model: "scripted",
      effort: null,
      permissionMode: "yolo",
      sessionId: `command-handover-${crypto.randomUUID()}`,
      cwd: dir,
    },
    permissionResolver: () => Promise.resolve("allow"),
    run: (runCtx, forkId) =>
      runForkLoopExternal({
        ctx: runCtx,
        name: "worker",
        body: "Check, then report.",
        allowSet: new Set(["Bash"]),
        scopedTools: [Bash],
        prompt: "Check the build.",
        agentId: "general-purpose",
        forkId,
        ...(options.isolation !== undefined ? { isolation: options.isolation } : {}),
      }),
  });
  if (options.callerId !== undefined) setTaskOwner(agentId, options.callerId);
  agents.push(agentId);
  return agentId;
}

function commandOf(ownerId: string | undefined) {
  return listRunning().find((task) => task.kind === "shell" && task.ownerId === ownerId);
}

function hasEnded(agentId: string): boolean {
  return getBackgroundTask(agentId)?.status === "completed";
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "command-handover-")));
  for (const name of ["OTHERSIDE_EPHEMERAL_SESSIONS_DIR", "OTHERSIDE_CONFIG_DIR"]) {
    savedEnv[name] = process.env[name];
  }
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(dir, "sessions");
  process.env.OTHERSIDE_CONFIG_DIR = join(dir, "config");
  emitQueue._resetForTests();
  clearBackgroundTasks();
  setCommandWaitLimitForTests(LIMIT_MS);
});

afterEach(async () => {
  for (const id of [...SHELLS.keys()]) killBackground(id);
  await stopAllProcessGroups();
  for (const agentId of agents) {
    killShellsForOwner(agentId);
    clearAgentSteers(agentId);
  }
  agents = [];
  setCommandWaitLimitForTests(null);
  providers.removeOverride(PROVIDER_ID);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  emitQueue._resetForTests();
  clearBackgroundTasks();
  removeScratch(dir);
});

describe.skipIf(process.platform === "win32")(
  "an agent that answered while its command still runs",
  () => {
    test("ends once its wait is over and leaves the command to the main conversation", async () => {
      const requests = scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      const agentId = launch();

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      expect(requests).toHaveLength(2);
      const command = commandOf(undefined);
      expect(command).toMatchObject({
        status: "running",
        startedBy: { agentId, description: "Check the build" },
      });
      expect(command?.isSidechain).toBeUndefined();
      const pid = SHELLS.get(command?.id ?? "")?.child?.pid;
      expect(listProcessGroups().find((group) => group.pgid === pid)?.ownerId).toBeNull();
      expect(() => process.kill(pid ?? 0, 0)).not.toThrow();
    }, 30_000);

    test("gives its owner one answer, and no second notification as it ends", async () => {
      scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      const agentId = launch();

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      const told = notices(agentId);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain(REPORT);
      expect(getBackgroundTask(agentId)?.result?.content).toContain(REPORT);
    }, 30_000);

    test("leaves the agent a record of what passed on, for a later run of it", async () => {
      scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      const agentId = launch();
      expect(await waitFor(() => hasEnded(agentId))).toBe(true);
      const task = getBackgroundTask(agentId);

      const records = await loadSubagentTranscript({
        cwd: dir,
        sessionId: task?.sessionId ?? "",
        forkId: agentId,
      });

      const last = records.at(-1);
      expect(last).toMatchObject({ type: "user_message" });
      expect(JSON.stringify(last)).toContain(`- ${commandOf(undefined)?.id}: `);
    }, 30_000);

    test("the command's own notification names the agent that started it", async () => {
      scriptedProvider([runCommand("sleep 1.5"), says(REPORT)]);
      const agentId = launch();
      expect(await waitFor(() => hasEnded(agentId))).toBe(true);
      const commandId = commandOf(undefined)?.id ?? "";

      expect(await waitFor(() => notices(commandId).length === 1)).toBe(true);

      const [notice] = notices(commandId);
      expect(notice).toContain("<status>completed</status>");
      expect(notice).toContain(`Agent "Check the build" (task-id ${agentId}) started this command`);
      expect(getBackgroundTask(commandId)?.terminalNotification).toBe("main");
    }, 30_000);

    test("a command that ends within the wait still wakes the agent", async () => {
      setCommandWaitLimitForTests(15_000);
      const answered = join(dir, "answered");
      const requests = scriptedProvider([
        runCommand(`until [ -e '${answered}' ]; do sleep 0.05; done; echo built`),
        (messages) => {
          writeFileSync(answered, "");
          return says(REPORT)(messages);
        },
        says(`Second ${REPORT}`),
      ]);
      const agentId = launch();

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      expect(requests).toHaveLength(3);
      expect(texts(requests[2] ?? []).join("\n")).toContain("<task-notification>");
      expect(notices(agentId)).toHaveLength(2);
      expect(notices(agentId)[1]).toContain(`Second ${REPORT}`);
    }, 30_000);

    test("a message within the wait is answered before the command changes hands", async () => {
      const requests = scriptedProvider([
        runCommand("sleep 1000"),
        says(REPORT),
        says(`Second ${REPORT}`),
      ]);
      const agentId = launch();
      expect(await waitFor(() => notices(agentId).length === 1)).toBe(true);
      const text = "Also check the tests.";
      queueAgentSteer(agentId, { text, blocks: [{ type: "text", text }] });

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      expect(texts(requests[2] ?? []).join("\n")).toContain(text);
      expect(notices(agentId)).toHaveLength(2);
      expect(commandOf(undefined)?.startedBy?.agentId).toBe(agentId);
    }, 30_000);

    test("a command passes to the background agent that called this one", async () => {
      const caller = startTask({
        parentToolCallId: "tool-caller",
        agentName: "caller",
        isBackgrounded: true,
        lifecycleMode: "detached",
      });
      const releaseCaller = emitQueue.registerOwner(caller.id);
      scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      const agentId = launch({ callerId: caller.id });

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      expect(commandOf(caller.id)?.startedBy?.agentId).toBe(agentId);
      expect(commandOf(undefined)).toBeUndefined();
      killShellsForOwner(caller.id);
      releaseCaller();
    }, 30_000);

    test("a command skips a caller that would end without waiting for it", async () => {
      const caller = startTask({
        parentToolCallId: "tool-caller",
        agentName: "caller",
        lifecycleMode: "linked",
      });
      const releaseCaller = emitQueue.registerOwner(caller.id);
      scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      const agentId = launch({ callerId: caller.id });

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      expect(commandOf(undefined)?.startedBy?.agentId).toBe(agentId);
      releaseCaller();
    }, 30_000);

    test("a run without a screen keeps waiting, since nobody would take the command", async () => {
      setRuntimeKind("print");
      try {
        const requests = scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
        const agentId = launch();
        expect(await waitFor(() => notices(agentId).length === 1)).toBe(true);
        await Bun.sleep(LIMIT_MS * 3);

        expect(requests).toHaveLength(2);
        expect(getBackgroundTask(agentId)?.status).toBe("running");
        expect(commandOf(agentId)).toBeDefined();
      } finally {
        setRuntimeKind(null);
      }
    }, 30_000);

    test("a user stop after the wait stops the command instead of passing it on", async () => {
      scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      const agentId = launch();
      startTask({
        parentToolCallId: "tool-child",
        agentName: "child",
        ownerId: agentId,
        parentTaskId: agentId,
        isBackgrounded: true,
        lifecycleMode: "detached",
      });
      expect(await waitFor(() => getBackgroundTask(agentId)?.parkedAt !== undefined)).toBe(true);
      await Bun.sleep(LIMIT_MS * 2);
      const command = commandOf(agentId);
      const task = getBackgroundTask(agentId);
      if (task === undefined || command === undefined) throw new Error("nothing is parked");

      stopTaskForUser(task);

      expect(await waitFor(() => getBackgroundTask(command.id)?.status !== "running")).toBe(true);
      expect(getBackgroundTask(command.id)?.startedBy).toBeUndefined();
    }, 30_000);

    test("an isolated agent's worktree outlives it while its command runs there", async () => {
      const git = (...args: string[]) =>
        Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], {
          cwd: dir,
        });
      git("init", "-b", "main");
      writeFileSync(join(dir, "readme.txt"), "hello");
      writeFileSync(join(dir, ".gitignore"), "/sessions/\n/config/\n/.otherside/\n");
      git("add", ".");
      git("commit", "-m", "initial");
      scriptedProvider([runCommand("sleep 3"), says(REPORT)]);
      const agentId = launch({ isolation: "worktree" });

      expect(await waitFor(() => hasEnded(agentId))).toBe(true);

      const worktree = /worktree: (\S+) \(branch /.exec(notices(agentId)[0] ?? "")?.[1] ?? "";
      expect(existsSync(worktree)).toBe(true);
      expect(SHELLS.get(commandOf(undefined)?.id ?? "")?.cwd).toBe(worktree);
      expect(await waitFor(() => !existsSync(worktree))).toBe(true);
      expect(commandOf(undefined)).toBeUndefined();
    }, 30_000);

    test("a user stop within the wait stops the command too", async () => {
      scriptedProvider([runCommand("sleep 1000"), says(REPORT)]);
      setCommandWaitLimitForTests(60_000);
      const agentId = launch();
      expect(await waitFor(() => getBackgroundTask(agentId)?.answeredAt !== undefined)).toBe(true);
      const task = getBackgroundTask(agentId);
      if (task === undefined) throw new Error("agent is gone");

      stopTaskForUser(task);

      expect(await waitFor(() => commandOf(agentId) === undefined)).toBe(true);
      expect(commandOf(undefined)).toBeUndefined();
    }, 30_000);
  },
);

function startWorkflow(ownerId: string): WorkflowTaskLifecycle {
  const workflow: WorkflowTaskLifecycle = {
    id: "wf-owned",
    type: "local_workflow",
    status: "running",
    ownerId,
    parentToolCallId: "tool-workflow",
    workflowRunId: "run-owned",
    cwd: dir,
    sessionId: "command-handover-workflow",
    workflowName: "test",
    description: "test workflow",
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: Date.now(),
    abortController: new AbortController(),
  };
  enrollWorkflowTask(workflow);
  return workflow;
}

describe("waitForRunRelease", () => {
  afterEach(resetWorkflowTasksForTests);

  const parked = (isHeld: () => boolean) => ({
    agentId: "agent-parked",
    lastRequestAt: Date.now(),
    isHeld,
  });

  test("releases at once a run whose last work ended without a word", async () => {
    let held = true;
    const release = waitForRunRelease(
      parked(() => held),
      new AbortController().signal,
    );
    const child = startTask({ parentToolCallId: "tool-child", agentName: "child" });
    held = false;
    completeTask(child.id, { content: "done", isError: false });

    expect(await release).toBe(true);
  });

  test("releases a run whose workflow the user stopped, which notifies nobody", async () => {
    const workflow = startWorkflow("agent-parked");
    const release = waitForRunRelease(
      parked(() => getWorkflowTask(workflow.id)?.status === "running"),
      new AbortController().signal,
    );
    killWorkflowTask(workflow.id, true);

    expect(await release).toBe(true);
  });

  test.each([
    "running",
    "paused",
  ] as const)("keeps a run whose workflow is %s, however long that takes", async (status) => {
    const agent = startTask({
      parentToolCallId: "tool-waiting",
      agentName: "waiting",
      isBackgrounded: true,
      lifecycleMode: "detached",
    });
    const workflow = startWorkflow(agent.id);
    let released = false;
    const wait = new AbortController();
    const release = waitForRunRelease(
      { agentId: agent.id, lastRequestAt: Date.now(), isHeld: () => status === "running" },
      wait.signal,
    ).then((outcome) => {
      released = outcome;
    });
    if (status === "paused") pauseWorkflowTask(workflow.id);
    await Bun.sleep(LIMIT_MS * 2);
    const other = startTask({ parentToolCallId: "tool-other", agentName: "other" });
    completeTask(other.id, { content: "done", isError: false });
    await Bun.sleep(20);

    expect(released).toBe(false);
    wait.abort();
    await release;
  });

  test("does not release a run once its wait is over", async () => {
    const wait = new AbortController();
    const release = waitForRunRelease(
      parked(() => false),
      wait.signal,
    );
    wait.abort();

    expect(await release).toBe(false);
  });
});
