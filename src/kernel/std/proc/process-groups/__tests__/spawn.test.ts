import { afterEach, expect, test } from "bun:test";
import {
  listProcessGroups,
  processGroupAlive,
  stopAllProcessGroups,
  stopProcessGroup,
} from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedProcess, spawnOwnedShell } from "@/kernel/std/proc/process-groups/spawn.ts";
import { readProcessRow, readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";

// Owned groups rely on POSIX process groups, signals and fork.
const isWindows = process.platform === "win32";
const groups = new Set<number>();
const strays = new Set<number>();

afterEach(async () => {
  await Promise.all([...groups].map(stopProcessGroup));
  groups.clear();
  for (const pid of strays) {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  strays.clear();
});

function alive(pid: number): boolean {
  const row = readProcessRow(pid);
  return !!row && !row.zombie;
}

async function firstLine(stream: ReadableStream<Uint8Array>): Promise<number> {
  const reader = stream.getReader();
  const deadline = setTimeout(() => void reader.cancel(), 2_000);
  let text = "";
  try {
    while (!text.includes("\n")) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
  return Number(text.trim());
}

// Leaves the group and the session, then detaches from its parent twice.
const DAEMONIZE = [
  "python3",
  "-c",
  "import os,time\nif os.fork(): os._exit(0)\nos.setsid()\nif os.fork(): os._exit(0)\nprint(os.getpid(), flush=True)\ntime.sleep(30)",
];

test.skipIf(isWindows)(
  "stopping a group reaches a descendant that daemonized out of it",
  async () => {
    const child = spawnOwnedProcess(DAEMONIZE, { stdout: "pipe", stderr: "ignore" });
    groups.add(child.pid);
    const daemon = await firstLine(child.stdout);
    strays.add(daemon);
    await child.exited;
    expect(alive(daemon)).toBe(true);
    await stopProcessGroup(child.pid);
    expect(alive(daemon)).toBe(false);
  },
);

test.skipIf(isWindows)(
  "a server that ignores the request to stop is not waited on as long as a command",
  async () => {
    const deaf = ["sh", "-c", "trap '' TERM; echo $$; while :; do sleep 1; done"];
    const pipes = { stdout: "pipe", stderr: "ignore" } as const;
    const server = spawnOwnedProcess(deaf, pipes, { kind: "service" });
    const command = spawnOwnedProcess(deaf, pipes);
    groups.add(server.pid).add(command.pid);
    await Promise.all([firstLine(server.stdout), firstLine(command.stdout)]);
    const swept = stopAllProcessGroups();
    expect(await Promise.race([server.exited.then(() => "server"), command.exited])).toBe("server");
    await swept;
    expect(alive(command.pid)).toBe(false);
  },
);

test.skipIf(isWindows)("the shutdown sweep stops every owned group with its tree", async () => {
  const child = spawnOwnedProcess(["sh", "-c", "sleep 30 & echo $!; wait"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  groups.add(child.pid);
  const sleeper = await firstLine(child.stdout);
  strays.add(sleeper);
  expect(listProcessGroups().some((group) => group.pgid === child.pid)).toBe(true);
  await stopAllProcessGroups();
  expect(alive(sleeper)).toBe(false);
  expect(alive(child.pid)).toBe(false);
});

test.skipIf(isWindows)(
  "the shutdown sweep stops forty groups inside its bound without stalling timers",
  async () => {
    const children = Array.from({ length: 40 }, () =>
      spawnOwnedProcess(["sleep", "30"], { stdout: "ignore", stderr: "ignore" }),
    );
    for (const child of children) groups.add(child.pid);
    let longestStall = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      longestStall = Math.max(longestStall, now - last);
      last = now;
    }, 10);
    const started = performance.now();
    try {
      await stopAllProcessGroups();
    } finally {
      clearInterval(ticker);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(longestStall).toBeLessThan(250);
    const table = readProcessTable();
    if (!table) throw new Error("Could not verify the shutdown process table");
    const live = new Set(table.filter((row) => !row.zombie).map((row) => row.pid));
    expect(children.filter((child) => live.has(child.pid))).toHaveLength(0);
  },
  8_000,
);

test.skipIf(isWindows)(
  "one process's row reads the same as its row in the full table",
  async () => {
    const child = spawnOwnedProcess(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    groups.add(child.pid);
    // The launcher holds the pid until it becomes the command; its row changes then.
    while (readProcessRow(child.pid)?.name !== "sleep") await Bun.sleep(5);
    const row = readProcessRow(child.pid);
    expect(row).toEqual(readProcessTable()?.find((entry) => entry.pid === child.pid));
    await stopProcessGroup(child.pid);
    await child.exited;
    expect(readProcessRow(child.pid)).toBeUndefined();
  },
);

test.skipIf(isWindows)(
  "checking a finished command for leftovers keeps timers firing while the table is read",
  async () => {
    const child = spawnOwnedShell("sleep 30 &", (script) => ["/bin/sh", "-c", script], {
      stdout: "ignore",
      stderr: "ignore",
    });
    groups.add(child.pid);
    await child.exited;
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 1);
    try {
      expect(await processGroupAlive(child.pid)).toBe(true);
    } finally {
      clearInterval(ticker);
    }
    expect(ticks).toBeGreaterThan(0);
  },
);
