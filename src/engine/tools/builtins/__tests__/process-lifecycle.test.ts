import { afterEach, expect, test } from "bun:test";
import {
  listProcessGroups,
  processGroupAlive,
  stopProcessGroup,
  waitForOwnerProcessGroups,
} from "@/kernel/std/proc/process-groups/index.ts";
import { readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { runForegroundWithAutoBg } from "../auto-bg.ts";
import {
  cleanupConversationShells,
  killBackground,
  killShellsForOwner,
  SHELLS,
  spawnBackground,
} from "../background.ts";
import { spawnShell } from "../exec.ts";
import { TaskStop } from "../task/task-control.ts";

// These lifecycle cases require POSIX shells, signals, process groups, and fork.
const isWindows = process.platform === "win32";
const created = new Set<number>();
afterEach(async () => {
  await Promise.all([...created].map(stopProcessGroup));
  created.clear();
});

function launch(command: string, ownerId = "test-owner") {
  const child = spawnShell(command, {
    cwd: process.cwd(),
    ownerId,
    sessionId: "test-session",
  });
  created.add(child.pid);
  return child;
}

for (const movesOnTimeout of [false, true]) {
  test.skipIf(isWindows)(
    `foreground leftovers survive until owner cleanup (auto background ${movesOnTimeout})`,
    async () => {
      const unrelated = launch("sleep 300", "other-owner");
      const ownerId = `leftover-owner-${movesOnTimeout}`;
      try {
        const outcome = await runForegroundWithAutoBg({
          command: "sleep 300 & echo $!",
          displayCommand: "start sleeper",
          parentToolCallId: "call-leftover",
          timeoutMs: 2_000,
          movesOnTimeout,
          ownerId,
          sessionId: "test-session",
          cwd: process.cwd(),
        });
        expect(outcome.promoted).toBe(false);
        if (outcome.promoted) throw new Error("Unexpected promotion");
        const pid = Number(outcome.result.stdout.trim());
        const group = listProcessGroups().find((entry) => entry.ownerId === ownerId);
        if (group) created.add(group.pgid);
        expect(pid).toBeGreaterThan(1);
        expect(alive(pid)).toBe(true);
        expect(outcome.result.processNotice).toContain(`pgid ${group?.pgid}`);
        expect(killShellsForOwner(ownerId)).toBe(1);
        await waitForOwnerProcessGroups(ownerId);
        expect(alive(pid)).toBe(false);
        expect(alive(unrelated.pid)).toBe(true);
      } finally {
        await waitForOwnerProcessGroups(ownerId);
      }
    },
  );
}

function launchTask(command: string) {
  const task = spawnBackground({
    execCommand: command,
    command,
    displayCommand: "test command",
    parentToolCallId: "call-background",
    cwd: process.cwd(),
    sessionId: "test-session",
  });
  if ("error" in task) throw new Error(task.error);
  const shell = SHELLS.get(task.id);
  if (!shell?.child) throw new Error("Missing shell");
  created.add(shell.child.pid);
  return shell;
}

test.skipIf(isWindows)(
  "TaskStop waits until the complete TERM-resistant tree is dead",
  async () => {
    const shell = launchTask("sh -c 'trap \"\" TERM; echo $$; sleep 300' & wait");
    try {
      const deadline = Date.now() + 2_000;
      while (!shell.stdout.buffer.snapshot().trim() && Date.now() < deadline) await Bun.sleep(20);
      const pid = Number(shell.stdout.buffer.snapshot().trim());
      expect(pid).toBeGreaterThan(1);
      const result = await TaskStop.run(
        { id: "call-stop", name: "TaskStop", input: { task_id: shell.id } },
        {
          cwd: process.cwd(),
          sessionId: "test-session",
          provider: "anthropic",
          model: "test-model",
          effort: null,
          permissionMode: "default",
        },
      );
      expect(result.is_error).not.toBe(true);
      expect(alive(pid)).toBe(false);
      expect(alive(shell.child!.pid)).toBe(false);
    } finally {
      killBackground(shell.id);
    }
  },
  5_000,
);

test.skipIf(isWindows)(
  "conversation replacement stops only unlisted main-session groups",
  async () => {
    const visible = launchTask("sleep 300");
    const agent = launch("sleep 300", "continuing-agent");
    const otherConversation = spawnShell("sleep 300", {
      cwd: process.cwd(),
      sessionId: "other-session",
    });
    const leftover = spawnShell("sleep 300 &", {
      cwd: process.cwd(),
      sessionId: "test-session",
    });
    created.add(otherConversation.pid);
    created.add(leftover.pid);
    try {
      await leftover.exited;
      expect(await processGroupAlive(leftover.pid)).toBe(true);
      await cleanupConversationShells("test-session");
      expect(await processGroupAlive(leftover.pid)).toBe(false);
      expect(alive(visible.child!.pid)).toBe(true);
      expect(alive(agent.pid)).toBe(true);
      expect(alive(otherConversation.pid)).toBe(true);
    } finally {
      const stopped = killBackground(visible.id);
      if ("ok" in stopped) await stopped.stopped;
    }
  },
);

function alive(pid: number): boolean {
  return readProcessTable()?.some((row) => row.pid === pid && !row.zombie) ?? false;
}

test.skipIf(isWindows)(
  "termination escalates for a TERM-resistant grandchild after its shell exits",
  async () => {
    const child = launch("sh -c 'trap \"\" TERM; echo $$; sleep 300' & wait");
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    const pid = Number(new TextDecoder().decode(value).trim());
    expect(pid).toBeGreaterThan(1);
    expect(alive(pid)).toBe(true);
    const started = Date.now();
    await stopProcessGroup(child.pid);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_500);
    expect(alive(pid)).toBe(false);
    expect(await processGroupAlive(child.pid)).toBe(false);
    await reader.cancel();
  },
  5_000,
);

test.skipIf(isWindows)(
  "a lost leader identity never grants ownership from a process group number alone",
  async () => {
    // A periodic reading that lands between the sleeper's start and its shell's end
    // proves the sleeper ours, and it is rightly stopped: only a launch no reading
    // saw tells what the group number alone grants.
    let survived = false;
    for (let attempt = 0; attempt < 5 && !survived; attempt += 1) {
      // Neither the exit gate nor the inherited marker is left to prove the sleeper ours.
      const child = launch(
        "trap - EXIT; env -u OTHERSIDE_PROCESS_GROUPS sleep 300 & echo $!",
        "unverified-owner",
      );
      const reader = child.stdout.getReader();
      let pid = 0;
      try {
        const next = await reader.read();
        pid = Number(new TextDecoder().decode(next.value).trim());
        expect(pid).toBeGreaterThan(1);
        await child.exited;
        killShellsForOwner("unverified-owner");
        await waitForOwnerProcessGroups("unverified-owner");
        survived = alive(pid);
      } finally {
        if (pid > 1) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await reader.cancel();
      }
    }
    expect(survived).toBe(true);
  },
  20_000,
);

test.skipIf(isWindows)(
  "the registry includes a foreground group immediately at spawn",
  async () => {
    const child = launch("sleep 300");
    expect(listProcessGroups().find((group) => group.pgid === child.pid)).toMatchObject({
      ownerId: "test-owner",
      sessionId: "test-session",
      command: "sleep 300",
    });
    await stopProcessGroup(child.pid);
    expect(alive(child.pid)).toBe(false);
  },
);

test.skipIf(isWindows)("a detached descendant is captured while its parent is alive", async () => {
  const child = launch(
    "python3 -c 'import os,time; pid=os.fork(); os.setsid() if pid == 0 else None; print(os.getpid(), flush=True); time.sleep(300)' & wait",
  );
  const reader = child.stdout.getReader();
  const pids = new Set<number>();
  const deadline = setTimeout(() => void reader.cancel(), 2_000);
  try {
    while (pids.size < 2) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const pid of new TextDecoder().decode(value).trim().split(/\s+/).map(Number))
        pids.add(pid);
    }
    expect(pids.size).toBe(2);
    expect([...pids].every((pid) => pid > 1)).toBe(true);
    await Bun.sleep(150);
    await stopProcessGroup(child.pid);
    expect([...pids].some(alive)).toBe(false);
  } finally {
    clearTimeout(deadline);
    await reader.cancel();
  }
});
