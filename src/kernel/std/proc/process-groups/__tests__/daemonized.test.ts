import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GROUP_MARKER_ENV } from "@/kernel/std/proc/process-groups/constants.ts";
import { readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// A runtime harness whose Bash command daemonizes out of its group (fork, setsid,
// fork) while the leader keeps running; needs POSIX process groups and python3.
const isWindows = process.platform === "win32";
const projectRoot = resolve(import.meta.dir, "../../../../../..");
const execModule = join(projectRoot, "src/engine/tools/builtins/exec.ts");
const shutdownModule = join(projectRoot, "src/kernel/std/proc/process-shutdown.ts");
const registryModule = join(projectRoot, "src/kernel/std/proc/process-groups/index.ts");
const DAEMONIZE =
  "python3 -c 'import os,time\nif os.fork(): os._exit(0)\nos.setsid()\nif os.fork(): os._exit(0)\nprint(os.getpid(), flush=True)\ntime.sleep(30)'; sleep 30";

const homes: string[] = [];
const started: { pid: number; started: string }[] = [];
const harnesses: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    if (harness.exitCode === null) harness.kill("SIGKILL");
    await harness.exited;
  }
  const table = readProcessTable() ?? [];
  for (const own of started.splice(0)) {
    if (table.some((row) => row.pid === own.pid && row.started === own.started && !row.zombie))
      process.kill(own.pid, "SIGKILL");
  }
  for (const home of homes.splice(0)) removeScratch(home);
});

function isolatedEnv(): Record<string, string | undefined> {
  const home = mkdtempSync(join(tmpdir(), "daemonized-"));
  homes.push(home);
  return { ...process.env, HOME: home, OTHERSIDE_CONFIG_DIR: home };
}

function alive(pid: number): boolean {
  return readProcessTable()?.some((row) => row.pid === pid && !row.zombie) ?? false;
}

function remember(pid: number): void {
  const row = readProcessTable()?.find((entry) => entry.pid === pid);
  if (row) started.push({ pid, started: row.started });
}

async function startHarness(env: Record<string, string | undefined>): Promise<number> {
  const script = `
    import { spawnShell } from ${JSON.stringify(execModule)};
    import { installProcessSignalHandlers } from ${JSON.stringify(shutdownModule)};
    installProcessSignalHandlers();
    const child = spawnShell(${JSON.stringify(DAEMONIZE)}, { cwd: process.cwd() });
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    console.log("DAEMON", new TextDecoder().decode(value).trim());
    setInterval(() => {}, 1_000);
  `;
  const harness = Bun.spawn([process.execPath, "-e", script], {
    cwd: projectRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  harnesses.push(harness);
  const reader = harness.stdout.getReader();
  const deadline = setTimeout(() => void reader.cancel(), 4_000);
  let output = "";
  try {
    while (!output.includes("\n")) {
      const next = await reader.read();
      if (next.done) throw new Error(`Harness ended early: ${output}`);
      output += new TextDecoder().decode(next.value);
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
  const daemon = Number(output.match(/DAEMON (\d+)/)?.[1]);
  expect(daemon).toBeGreaterThan(1);
  remember(daemon);
  return daemon;
}

async function recover(env: Record<string, string | undefined>): Promise<void> {
  const recovery = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { recoverAbandonedProcessGroups } from ${JSON.stringify(registryModule)}; await recoverAbandonedProcessGroups();`,
    ],
    { cwd: projectRoot, env, stdout: "ignore", stderr: "pipe" },
  );
  expect(await recovery.exited).toBe(0);
}

for (const signal of ["SIGTERM", "SIGHUP"] as const) {
  test.skipIf(isWindows)(
    `${signal} on the runtime stops a command that daemonized`,
    async () => {
      const env = isolatedEnv();
      const daemon = await startHarness(env);
      const harness = harnesses[0]!;
      harness.kill(signal);
      await harness.exited;
      expect(alive(daemon)).toBe(false);
    },
    8_000,
  );
}

test.skipIf(isWindows)(
  "the next start recovers a daemonized command from a crashed runtime",
  async () => {
    const env = isolatedEnv();
    const daemon = await startHarness(env);
    const harness = harnesses[0]!;
    harness.kill("SIGKILL");
    await harness.exited;
    expect(alive(daemon)).toBe(true);
    await recover(env);
    expect(alive(daemon)).toBe(false);
  },
  8_000,
);

test.skipIf(isWindows)(
  "recovery never signals a process that only shares a journaled marker's start window",
  async () => {
    const env = isolatedEnv();
    const owner = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const runtime = readProcessTable()?.find((row) => row.pid === owner.pid);
    if (!runtime) throw new Error("Missing runtime identity");
    owner.kill("SIGKILL");
    await owner.exited;
    // Started after the journaled group, but carrying a different marker.
    const stranger = Bun.spawn(["python3", "-c", "import time; time.sleep(30)"], {
      env: { ...process.env, [GROUP_MARKER_ENV]: "another-runtime-marker" },
      stdout: "ignore",
      stderr: "ignore",
    });
    harnesses.push(stranger);
    await Bun.sleep(100);
    const directory = join(env.OTHERSIDE_CONFIG_DIR!, "process-groups");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(
      join(directory, "crashed-runtime.json"),
      JSON.stringify({
        version: 1,
        runtime: { pid: runtime.pid, started: runtime.started },
        groups: [
          {
            pgid: owner.pid,
            ownerId: null,
            sessionId: "test-session",
            startedAt: Date.now() - 5_000,
            command: "sleep 30",
            kind: "command",
            leaderStart: runtime.started,
            marker: "journaled-marker",
            members: [],
          },
        ],
      }),
      { mode: 0o600 },
    );
    await recover(env);
    expect(alive(stranger.pid)).toBe(true);
  },
  8_000,
);
