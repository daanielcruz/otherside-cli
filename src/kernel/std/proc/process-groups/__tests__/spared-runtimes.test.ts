import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stopAllProcessGroups, stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedShell } from "@/kernel/std/proc/process-groups/spawn.ts";
import { readProcessRow, readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// A command of session A launches session B with nohup, so B lives inside A's
// command group while that group's leader is still running. B announces itself
// in a journal and owns no group; its child stays in the same process group.
// Needs POSIX process groups. Every home is a fresh temporary directory.
const isWindows = process.platform === "win32";
const projectRoot = resolve(import.meta.dir, "../../../../../..");
const spawnModule = join(projectRoot, "src/kernel/std/proc/process-groups/spawn.ts");
const shellArgv = (script: string): string[] => ["/bin/sh", "-c", script];
const registryModule = join(projectRoot, "src/kernel/std/proc/process-groups/index.ts");

const homes: string[] = [];
const started: { pid: number; started: string }[] = [];
let commandGroup: number | undefined;
const harnesses: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  if (commandGroup !== undefined) await stopProcessGroup(commandGroup);
  commandGroup = undefined;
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

function alive(pid: number): boolean {
  const row = readProcessRow(pid);
  return !!row && !row.zombie;
}

function remember(pid: number): number {
  const row = readProcessRow(pid);
  if (row) started.push({ pid, started: row.started });
  return pid;
}

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "spared-runtime-"));
  homes.push(home);
  return home;
}

/** Session B: announces its runtime, starts a plain child, records both pids. */
function writeSessionB(home: string): { script: string; record: string } {
  const record = join(home, "session-b.pids");
  const script = join(home, "session-b.ts");
  writeFileSync(
    script,
    `import { announceProcessRuntime } from ${JSON.stringify(registryModule)};
announceProcessRuntime();
const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
await Bun.write(${JSON.stringify(record)}, \`\${process.pid} \${child.pid}\`);
setInterval(() => {}, 1_000);
`,
  );
  return { script, record };
}

/** The command session A runs: B under nohup, then the leader keeps running. */
function launchCommand(sessionB: string): string {
  return `nohup '${process.execPath}' '${sessionB}' >/dev/null 2>&1 &\nsleep 30`;
}

async function sessionBPids(record: string): Promise<{ runtime: number; child: number }> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    try {
      const [runtime, child] = readFileSync(record, "utf8").trim().split(" ").map(Number);
      if (runtime && child && runtime > 1 && child > 1) {
        // B's journal is written before the record; give the table a moment to list both.
        await Bun.sleep(100);
        return { runtime: remember(runtime), child: remember(child) };
      }
    } catch {}
    await Bun.sleep(50);
  }
  throw new Error("Session B never started");
}

test.skipIf(isWindows)(
  "session end spares a live session launched inside its command's group",
  async () => {
    const home = scratchHome();
    const sessionB = writeSessionB(home);
    const command = spawnOwnedShell(launchCommand(sessionB.script), shellArgv, {
      cwd: home,
      stdout: "ignore",
      stderr: "ignore",
    });
    commandGroup = command.pid;
    const b = await sessionBPids(sessionB.record);
    const group = readProcessRow(b.runtime)?.group;
    expect(group).toBe(command.pid);
    await stopAllProcessGroups();
    expect(alive(command.pid)).toBe(false);
    expect(alive(b.runtime)).toBe(true);
    expect(alive(b.child)).toBe(true);
  },
  10_000,
);

test.skipIf(isWindows)(
  "crash recovery spares a live session launched inside the crashed command's group",
  async () => {
    const home = scratchHome();
    const env = { ...process.env, HOME: home, OTHERSIDE_CONFIG_DIR: home };
    const sessionB = writeSessionB(home);
    const sessionA = `
      import { spawnOwnedShell } from ${JSON.stringify(spawnModule)};
      const child = spawnOwnedShell(${JSON.stringify(launchCommand(sessionB.script))}, (script) => ["/bin/sh", "-c", script], { stdout: "ignore", stderr: "ignore" });
      console.log(child.pid);
      setInterval(() => {}, 1_000);
    `;
    const harness = Bun.spawn([process.execPath, "-e", sessionA], {
      cwd: projectRoot,
      env,
      stdout: "pipe",
      stderr: "ignore",
    });
    harnesses.push(harness);
    const reader = harness.stdout.getReader();
    const leader = remember(Number(new TextDecoder().decode((await reader.read()).value).trim()));
    reader.releaseLock();
    const b = await sessionBPids(sessionB.record);
    harness.kill("SIGKILL");
    await harness.exited;
    const recovery = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { recoverAbandonedProcessGroups } from ${JSON.stringify(registryModule)}; await recoverAbandonedProcessGroups();`,
      ],
      { cwd: projectRoot, env, stdout: "ignore", stderr: "ignore" },
    );
    expect(await recovery.exited).toBe(0);
    expect(alive(leader)).toBe(false);
    expect(alive(b.runtime)).toBe(true);
    expect(alive(b.child)).toBe(true);
  },
  12_000,
);
