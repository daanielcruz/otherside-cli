import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import { launchDetachedFork } from "@/engine/background/subagents/fork/detached.ts";
import { hasOwnedWorkAwaitingAnswer } from "@/engine/background/subagents/fork/loop-runner.ts";
import {
  answerParkedTask,
  clear as clearBackgroundTasks,
  completeTask,
  get as getBackgroundTask,
  list as listAll,
  listRunning,
  setTaskParked,
  startShellTask,
  startTask,
  stopAllAgentsForUser,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { killShellsForOwner } from "@/engine/tools/builtins/background.ts";
import { Bash } from "@/engine/tools/builtins/bash.ts";
import { ListAgents } from "@/engine/tools/builtins/listagents.ts";
import { TaskStop } from "@/engine/tools/builtins/task/task-control.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// A backgrounded agent whose turn ends while background work it started still
// runs answers its owner at once and stays parked for that work: it never sits
// as a running row with its answer withheld until the work happens to exit.

const OWNER = "answer-owner";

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

function parkedAgent(options: { linked?: boolean } = {}) {
  const task = startTask({
    parentToolCallId: `tool-${crypto.randomUUID()}`,
    agentName: "worker",
    description: "Build the preview",
    isBackgrounded: options.linked !== true,
    ...(options.linked === true ? { lifecycleMode: "linked" as const } : {}),
  });
  setTaskParked(task.id, true);
  return task;
}

beforeEach(() => {
  emitQueue._resetForTests();
  clearBackgroundTasks();
});

afterEach(() => {
  emitQueue._resetForTests();
  clearBackgroundTasks();
});

describe("answerParkedTask", () => {
  test("notifies the answer at once and keeps the run parked", () => {
    const task = parkedAgent();

    expect(answerParkedTask(task.id, "Preview is up on port 3006.")).toBe(true);

    const [notification] = agentNotifications(task.id);
    expect(notification).toContain("<status>completed</status>");
    expect(notification).toContain(
      '<summary>Agent "Build the preview" is waiting on its own background work</summary>',
    );
    expect(notification).toContain("<result>Preview is up on port 3006.</result>");
    expect(notification).toContain("background work it started is still running");
    const current = getBackgroundTask(task.id);
    expect(current?.status).toBe("running");
    expect(current?.parkedAt).toBeDefined();
    expect(current?.answeredAt).toBeDefined();
  });

  test("answers once per park, and again after a wake", () => {
    const task = parkedAgent();
    expect(answerParkedTask(task.id, "first")).toBe(true);
    expect(answerParkedTask(task.id, "first again")).toBe(false);

    setTaskParked(task.id, false);
    expect(getBackgroundTask(task.id)?.answeredAt).toBeUndefined();
    setTaskParked(task.id, true);
    expect(answerParkedTask(task.id, "second")).toBe(true);

    expect(agentNotifications(task.id)).toHaveLength(2);
  });

  test("the run's final completion still notifies after an answer", () => {
    const task = parkedAgent();
    answerParkedTask(task.id, "interim");
    setTaskParked(task.id, false);

    completeTask(task.id, { content: "final", isError: false });

    const notifications = agentNotifications(task.id);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toContain("<result>final</result>");
    expect(getBackgroundTask(task.id)?.answeredAt).toBeUndefined();
  });

  test("a linked run or a live turn never answers early", () => {
    const linked = parkedAgent({ linked: true });
    expect(answerParkedTask(linked.id, "linked")).toBe(false);

    const live = startTask({
      parentToolCallId: "tool-live",
      agentName: "worker",
      isBackgrounded: true,
    });
    expect(answerParkedTask(live.id, "live")).toBe(false);
    expect(emitQueue.peek()).toHaveLength(0);
  });
});

describe("a user stop of a parked agent", () => {
  test("after its answer tells its owner nothing more", () => {
    const task = parkedAgent();
    answerParkedTask(task.id, "Preview is up on port 3006.");

    expect(stopTaskForUser(task)).toBe(true);

    expect(getBackgroundTask(task.id)?.status).toBe("killed");
    const notifications = agentNotifications(task.id);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("<status>completed</status>");
  });

  test("before any answer still tells its owner it was stopped", () => {
    const task = parkedAgent();

    stopTaskForUser(task);

    const notifications = agentNotifications(task.id);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("<status>killed</status>");
    expect(notifications[0]).toContain("was stopped by user");
  });
});

describe("stopping every agent at once", () => {
  function mainNotes(): { text: string; autoTurn: boolean | undefined }[] {
    return emitQueue
      .peek()
      .flatMap((item) =>
        item.payload.kind === "task_notification_xml" &&
        !item.payload.text.includes("<task-notification>")
          ? [{ text: item.payload.text, autoTurn: item.autoTurn }]
          : [],
      );
  }

  test("stops agents that answered and agents still working", () => {
    const answered = parkedAgent();
    answerParkedTask(answered.id, "Preview is up.");
    const working = startTask({
      parentToolCallId: "tool-working",
      agentName: "worker",
      description: "Read the code",
      isBackgrounded: true,
    });

    expect(stopAllAgentsForUser()).toBe(true);

    expect(getBackgroundTask(answered.id)?.status).toBe("killed");
    expect(getBackgroundTask(working.id)?.status).toBe("killed");
  });

  test("sends no agent's own stop notification", () => {
    const working = startTask({
      parentToolCallId: "tool-working",
      agentName: "worker",
      description: "Read the code",
      isBackgrounded: true,
    });
    stopAllAgentsForUser();
    expect(agentNotifications(working.id)).toEqual([]);
  });

  test("tells the main conversation with one note that waits for its next message", () => {
    parkedAgent();
    stopAllAgentsForUser();
    expect(mainNotes()).toEqual([
      { text: 'Background agent "Build the preview" was stopped by the user.', autoTurn: false },
    ]);
  });

  test("names every agent it stopped in that note", () => {
    parkedAgent();
    startTask({
      parentToolCallId: "tool-working",
      agentName: "worker",
      description: "Read the code",
      isBackgrounded: true,
    });
    stopAllAgentsForUser();
    expect(mainNotes().map((note) => note.text)).toEqual([
      '2 background agents were stopped by the user: "Build the preview", "Read the code".',
    ]);
  });

  test("does nothing when no agent is alive", () => {
    expect(stopAllAgentsForUser()).toBe(false);
    expect(mainNotes()).toEqual([]);
  });
});

describe("hasOwnedWorkAwaitingAnswer", () => {
  test("a background command does not hold the answer back", () => {
    startShellTask({
      shellId: "shell-owned",
      command: "yarn dev",
      parentToolCallId: "tool-shell",
      ownerId: OWNER,
      startedAt: Date.now(),
    });
    expect(hasOwnedWorkAwaitingAnswer(OWNER)).toBe(false);
  });

  test("an agent holds the answer back until it has answered itself", () => {
    const child = startTask({
      parentToolCallId: "tool-child",
      agentName: "child",
      ownerId: OWNER,
      isBackgrounded: true,
    });
    expect(hasOwnedWorkAwaitingAnswer(OWNER)).toBe(true);
    setTaskParked(child.id, true);
    answerParkedTask(child.id, "child answer");
    expect(hasOwnedWorkAwaitingAnswer(OWNER)).toBe(false);
  });
});

const providerId = "answer-while-parked" as RequestContext["provider"];

function scriptedProvider(turns: ProviderEvent[][]): void {
  let turn = 0;
  providers.register({
    id: providerId,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: () => ({}),
    startStreamAttempt: () => {
      const current = turns[Math.min(turn, turns.length - 1)] ?? [];
      turn++;
      return {
        events: (async function* () {
          for (const event of current) yield event;
        })(),
        abort: () => {},
      };
    },
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
}

function reply(text: string): ProviderEvent[] {
  return [
    { kind: "message_start" },
    { kind: "text_delta", text },
    { kind: "message_stop", stop_reason: "stop" },
  ];
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A shell loop that runs until the test creates `releaseFile`, then exits on its own. */
function untilReleased(releaseFile: string): string {
  return `while [ ! -e ${releaseFile} ]; do sleep 0.05; done`;
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

describe.skipIf(process.platform === "win32")(
  "a background agent whose command outlives its timeout",
  () => {
    let dir: string;
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "answer-while-parked-"));
      for (const name of ["OTHERSIDE_EPHEMERAL_SESSIONS_DIR", "OTHERSIDE_CONFIG_DIR"]) {
        savedEnv[name] = process.env[name];
      }
      process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(dir, "sessions");
      process.env.OTHERSIDE_CONFIG_DIR = join(dir, "config");
    });

    afterEach(() => {
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      removeScratch(dir);
    });

    test("answers while the moved command runs, then answers again when it ends", async () => {
      const releaseFile = join(dir, "release");
      scriptedProvider([
        [
          { kind: "message_start" },
          {
            kind: "tool_call_complete",
            id: "slow-call",
            name: "Bash",
            input: {
              command: `cd ${dir} && ${untilReleased(releaseFile)}`,
              timeout: 1_000,
              dangerouslyDisableSandbox: true,
            },
          },
          { kind: "message_stop", stop_reason: "tool_calls" },
        ],
        reply(
          "Report: the slow check was handed to the background after its timeout, and the rest of the work is finished and verified.",
        ),
        reply(
          "Report: the slow check finished in the background, so every part of the work is now finished and verified.",
        ),
      ]);
      const ctx: RequestContext = {
        provider: providerId,
        model: "scripted",
        effort: null,
        permissionMode: "yolo",
        sessionId: `answer-while-parked-${crypto.randomUUID()}`,
        cwd: dir,
      };
      const { agentId } = launchDetachedFork({
        name: "worker",
        agentId: "general-purpose",
        description: "Run the slow check",
        prompt: "Run the slow check.",
        parentToolCallId: "tool-launch",
        ctx,
        permissionResolver: () => Promise.resolve("allow"),
        run: (runCtx, forkId) =>
          runForkLoopExternal({
            ctx: runCtx,
            name: "worker",
            body: "Run the check, then report.",
            allowSet: new Set(["Bash"]),
            scopedTools: [Bash],
            prompt: "Run the slow check.",
            agentId: "general-purpose",
            forkId,
          }),
      });

      try {
        const answered = await waitFor(() => agentNotifications(agentId).length === 1, 6_000);
        expect(answered).toBe(true);
        expect(agentNotifications(agentId)[0]).toContain("handed to the background");
        expect(getBackgroundTask(agentId)?.status).toBe("running");
        expect(getBackgroundTask(agentId)?.answeredAt).toBeDefined();
        expect(
          listRunning().some((task) => task.kind === "shell" && task.ownerId === agentId),
        ).toBe(true);

        writeFileSync(releaseFile, "");
        const finished = await waitFor(
          () => getBackgroundTask(agentId)?.status === "completed",
          15_000,
        );
        expect(finished).toBe(true);
        const notifications = agentNotifications(agentId);
        expect(notifications).toHaveLength(2);
        expect(notifications[1]).toContain("slow check finished in the background");
        expect(listRunning().some((task) => task.ownerId === agentId)).toBe(false);
      } finally {
        killShellsForOwner(agentId);
      }
    }, 30_000);

    test.each([
      "exit",
      "TaskStop",
    ])("a parked agent wakes after its command ends by %s", async (ending) => {
      const pidFile = join(dir, "server.pid");
      const releaseFile = join(dir, "release");
      scriptedProvider([
        [
          { kind: "message_start" },
          {
            kind: "tool_call_complete",
            id: "serve-call",
            name: "Bash",
            input: {
              command: `(${untilReleased(releaseFile)}) & echo $! > ${pidFile}; wait`,
              run_in_background: true,
              dangerouslyDisableSandbox: true,
            },
          },
          { kind: "message_stop", stop_reason: "tool_calls" },
        ],
        reply(
          "Report: the preview server is running in the background and every other part of the work is finished and verified.",
        ),
        reply(
          "Report: the preview server stopped serving, so every part of the work is now finished and verified.",
        ),
      ]);
      const ctx: RequestContext = {
        provider: providerId,
        model: "scripted",
        effort: null,
        permissionMode: "yolo",
        sessionId: `answer-while-parked-${crypto.randomUUID()}`,
        cwd: dir,
      };
      const { agentId } = launchDetachedFork({
        name: "worker",
        agentId: "general-purpose",
        description: "Serve the preview",
        prompt: "Serve the preview.",
        parentToolCallId: "tool-serve",
        ctx,
        permissionResolver: () => Promise.resolve("allow"),
        run: (runCtx, forkId) =>
          runForkLoopExternal({
            ctx: runCtx,
            name: "worker",
            body: "Serve the preview, then report.",
            allowSet: new Set(["Bash"]),
            scopedTools: [Bash],
            prompt: "Serve the preview.",
            agentId: "general-purpose",
            forkId,
          }),
      });
      const ownedShell = () =>
        listAll().find((task) => task.kind === "shell" && task.ownerId === agentId);

      try {
        expect(await waitFor(() => agentNotifications(agentId).length === 1, 6_000)).toBe(true);
        expect(await waitFor(() => existsSync(pidFile), 2_000)).toBe(true);
        const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
        expect(processAlive(pid)).toBe(true);
        expect(ownedShell()?.status).toBe("running");
        expect(getBackgroundTask(agentId)?.answeredAt).toBeDefined();
        const listed = await ListAgents.run({ id: "list", name: "ListAgents", input: {} }, ctx);
        expect(listed.content).toContain(`${agentId}\tcompleted\tServe the preview`);
        expect(agentNotifications(agentId)[0]).toContain("preview server is running");

        if (ending === "TaskStop") {
          const shell = ownedShell();
          if (!shell) throw new Error("missing preview command");
          const stop = await TaskStop.run(
            { id: "stop", name: "TaskStop", input: { task_id: shell.id } },
            ctx,
          );
          expect(stop.is_error).not.toBe(true);
          expect(ownedShell()?.stopCause).toBe("main_session");
        } else {
          writeFileSync(releaseFile, "");
        }
        const finished = await waitFor(
          () => getBackgroundTask(agentId)?.status === "completed",
          15_000,
        );
        expect(finished).toBe(true);
        expect(ownedShell()?.status).toBe(ending === "exit" ? "completed" : "killed");
        expect(ownedShell()?.terminalNotification).toBe("parent");
        expect(agentNotifications(ownedShell()?.id ?? "")).toHaveLength(0);
        const notifications = agentNotifications(agentId);
        expect(notifications).toHaveLength(2);
        expect(notifications[1]).toContain("stopped serving");
        expect(processAlive(pid)).toBe(false);
      } finally {
        killShellsForOwner(agentId);
      }
    }, 30_000);
  },
);
