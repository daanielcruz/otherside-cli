import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import { launchDetachedFork } from "@/engine/background/subagents/fork/detached.ts";
import type { SubagentResult } from "@/engine/background/subagents/fork/types.ts";
import {
  type BackgroundTask,
  clear as clearBackgroundTasks,
  get as getBackgroundTask,
  list as listBackgroundTasks,
  startTask,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Bash, killShellsForOwner } from "@/engine/tools/builtins/bash.ts";
import { waitForOwnerProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// An agent's own background commands end with its run, except while it runs as
// a background agent whose turn ended on its own: that agent answers, stays
// alive for them, and they end when it is stopped.

const providerId = "owned-shell-lifecycle" as RequestContext["provider"];
const SETTLE_MS = 8_000;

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

// The command's own child records its pid, so the test can prove the whole
// process tree is gone and not only the shell that started it.
function backgroundCommand(pidFile: string): ProviderEvent[] {
  return [
    { kind: "message_start" },
    {
      kind: "tool_call_complete",
      id: "serve-call",
      name: "Bash",
      input: {
        command: `sleep 60 & echo $! > ${pidFile}; wait`,
        run_in_background: true,
        dangerouslyDisableSandbox: true,
      },
    },
    { kind: "message_stop", stop_reason: "tool_calls" },
  ];
}

const REPORT =
  "Report: the preview server was started in the background and every other part of the work is finished and verified.";

function forkSpec(ctx: RequestContext, forkId?: string) {
  return {
    ctx,
    name: "worker",
    body: "Start the preview, then report.",
    allowSet: new Set(["Bash"]),
    scopedTools: [Bash],
    prompt: "Start the preview.",
    agentId: "general-purpose",
    ...(forkId !== undefined ? { forkId } : {}),
  };
}

function allow(): Promise<"allow"> {
  return Promise.resolve("allow");
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

function settlesWithin<T>(run: Promise<T>, timeoutMs: number): Promise<boolean> {
  return Promise.race([run.then(() => true), Bun.sleep(timeoutMs).then(() => false)]);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function recordedPid(pidFile: string): number {
  return existsSync(pidFile) ? Number.parseInt(readFileSync(pidFile, "utf8"), 10) : Number.NaN;
}

function shellTasks(): BackgroundTask[] {
  return listBackgroundTasks().filter((task) => task.kind === "shell");
}

function taskNotifications(taskId: string): string[] {
  return emitQueue
    .peek()
    .flatMap((item) =>
      item.payload.kind === "task_notification_xml" &&
      item.payload.text.includes(`<task-id>${taskId}</task-id>`)
        ? [item.payload.text]
        : [],
    );
}

describe.skipIf(process.platform === "win32")("an agent's own background commands", () => {
  let dir: string;
  let pidFile: string;
  let abort: AbortController;
  const savedEnv: Record<string, string | undefined> = {};

  function context(): RequestContext {
    return {
      provider: providerId,
      model: "scripted",
      effort: null,
      permissionMode: "yolo",
      sessionId: `owned-shell-lifecycle-${crypto.randomUUID()}`,
      cwd: dir,
      abortSignal: abort.signal,
    };
  }

  async function expectCommandGone(ownerId: string): Promise<void> {
    await waitForOwnerProcessGroups(ownerId);
    const pid = recordedPid(pidFile);
    expect(Number.isNaN(pid)).toBe(false);
    expect(await waitFor(() => !processAlive(pid), 5_000)).toBe(true);
    const [shell] = shellTasks();
    expect(shell?.ownerId).toBe(ownerId);
    expect(shell?.status).toBe("killed");
    expect(taskNotifications(shell?.id ?? "")).toHaveLength(0);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "owned-shell-lifecycle-"));
    pidFile = join(dir, "server.pid");
    abort = new AbortController();
    for (const name of ["OTHERSIDE_EPHEMERAL_SESSIONS_DIR", "OTHERSIDE_CONFIG_DIR"]) {
      savedEnv[name] = process.env[name];
    }
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(dir, "sessions");
    process.env.OTHERSIDE_CONFIG_DIR = join(dir, "config");
    emitQueue._resetForTests();
    clearBackgroundTasks();
  });

  afterEach(async () => {
    abort.abort();
    for (const task of listBackgroundTasks()) {
      if (task.kind === "agent" && task.status === "running") stopTaskForUser(task);
    }
    const owners = new Set(shellTasks().flatMap((task) => task.ownerId ?? []));
    for (const ownerId of owners) {
      killShellsForOwner(ownerId);
      await waitForOwnerProcessGroups(ownerId);
    }
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    emitQueue._resetForTests();
    clearBackgroundTasks();
    removeScratch(dir);
  });

  test("a foreground agent answers at once and its command is stopped", async () => {
    scriptedProvider([backgroundCommand(pidFile), reply(REPORT)]);
    const task = startTask({
      parentToolCallId: "tool-foreground",
      agentName: "worker",
      lifecycleMode: "linked",
    });
    let result: SubagentResult | undefined;
    const run = runWithPermissionResolver(allow, () =>
      runForkLoopExternal(forkSpec({ ...context(), bgTaskId: task.id }, task.id)),
    ).then((settled) => {
      result = settled;
    });

    expect(await settlesWithin(run, SETTLE_MS)).toBe(true);
    expect(result?.isError).toBe(false);
    expect(result?.output).toContain("preview server was started");
    await expectCommandGone(task.id);
  }, 30_000);

  test("a workflow agent answers at once and its command is stopped", async () => {
    scriptedProvider([backgroundCommand(pidFile), reply(REPORT)]);
    let result: SubagentResult | undefined;
    const run = runWithPermissionResolver(allow, () =>
      runForkLoopExternal({ ...forkSpec(context()), parentToolCallId: "workflow-agent-call" }),
    ).then((settled) => {
      result = settled;
    });

    expect(await settlesWithin(run, SETTLE_MS)).toBe(true);
    expect(result?.output).toContain("preview server was started");
    const ownerId = shellTasks()[0]?.ownerId;
    expect(ownerId).toStartWith("fork_");
    await expectCommandGone(ownerId ?? "");
  }, 30_000);

  test("a background agent that is stopped takes its command with it", async () => {
    scriptedProvider([backgroundCommand(pidFile), reply(REPORT)]);
    const { agentId } = launchDetachedFork({
      name: "worker",
      agentId: "general-purpose",
      description: "Start the preview",
      prompt: "Start the preview.",
      parentToolCallId: "tool-launch",
      ctx: context(),
      permissionResolver: allow,
      run: (runCtx, forkId) => runForkLoopExternal(forkSpec(runCtx, forkId)),
    });

    expect(await waitFor(() => taskNotifications(agentId).length === 1, SETTLE_MS)).toBe(true);
    expect(await waitFor(() => !Number.isNaN(recordedPid(pidFile)), SETTLE_MS)).toBe(true);
    expect(shellTasks()[0]?.status).toBe("running");
    expect(processAlive(recordedPid(pidFile))).toBe(true);

    const agent = getBackgroundTask(agentId);
    if (agent === undefined) throw new Error("missing agent task");
    stopTaskForUser(agent);

    expect(getBackgroundTask(agentId)?.status).toBe("killed");
    expect(await waitFor(() => shellTasks()[0]?.status === "killed", SETTLE_MS)).toBe(true);
    await expectCommandGone(agentId);
  }, 30_000);

  test("an aborted foreground agent takes its command with it", async () => {
    scriptedProvider([
      backgroundCommand(pidFile),
      [
        { kind: "message_start" },
        {
          kind: "tool_call_complete",
          id: "wait-call",
          name: "Bash",
          input: { command: "sleep 30", dangerouslyDisableSandbox: true },
        },
        { kind: "message_stop", stop_reason: "tool_calls" },
      ],
      reply(REPORT),
    ]);
    const task = startTask({
      parentToolCallId: "tool-aborted",
      agentName: "worker",
      lifecycleMode: "linked",
    });
    const run = runWithPermissionResolver(allow, () =>
      runForkLoopExternal(forkSpec({ ...context(), bgTaskId: task.id }, task.id)),
    ).catch(() => undefined);

    expect(await waitFor(() => !Number.isNaN(recordedPid(pidFile)), SETTLE_MS)).toBe(true);
    abort.abort();

    expect(await settlesWithin(run, SETTLE_MS)).toBe(true);
    await expectCommandGone(task.id);
  }, 30_000);
});
