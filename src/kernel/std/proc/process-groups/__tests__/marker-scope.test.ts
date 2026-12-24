import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";
import { GROUP_GRACE_MS } from "@/kernel/std/proc/process-groups/constants.ts";
import { stopAllProcessGroups, stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedShell } from "@/kernel/std/proc/process-groups/spawn.ts";
import { readProcessRow, readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// A marker proves ownership only for processes started while the owning group's
// leader lived. Needs POSIX groups; the multiplexer case needs tmux on PATH and
// runs it on a private socket, so the user's own tmux server is never touched.
const isWindows = process.platform === "win32";
const hasTmux = !isWindows && Bun.which("tmux") !== null;
const projectRoot = resolve(import.meta.dir, "../../../../../..");
const execModule = join(projectRoot, "src/engine/tools/builtins/exec.ts");
const registryModule = join(projectRoot, "src/kernel/std/proc/process-groups/index.ts");

const started: { pid: number; started: string }[] = [];
const sockets: string[] = [];
const homes: string[] = [];
let commandGroup: number | undefined;
const harnesses: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  if (commandGroup !== undefined) await stopProcessGroup(commandGroup);
  commandGroup = undefined;
  for (const harness of harnesses.splice(0)) {
    if (harness.exitCode === null) harness.kill("SIGKILL");
    await harness.exited;
  }
  for (const socket of sockets.splice(0)) {
    await runTmux(socket, { args: ["kill-server"] });
  }
  const table = readProcessTable() ?? [];
  for (const own of started.splice(0)) {
    if (!table.some((row) => row.pid === own.pid && row.started === own.started && !row.zombie))
      continue;
    try {
      process.kill(own.pid, "SIGKILL");
    } catch (error) {
      if (!isErrno(error, "ESRCH")) throw error;
    }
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

function scratch(): string {
  const directory = mkdtempSync(join(tmpdir(), "marker-scope-"));
  homes.push(directory);
  return directory;
}

async function runTmux(
  socket: string,
  options: { args: string[]; env?: Record<string, string | undefined> },
) {
  const child = Bun.spawn(["tmux", "-S", basename(socket), ...options.args], {
    cwd: dirname(socket),
    env: options.env ?? process.env,
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = await new Response(child.stdout).text();
  await child.exited;
  return output.trim();
}

test.skipIf(!hasTmux)(
  "a multiplexer window opened after the command ended is never stopped with the session",
  async () => {
    const socket = join(scratch(), "tmux.sock");
    sockets.push(socket);
    // The agent's command starts a detached tmux server and returns.
    const command = spawnOwnedShell(
      `tmux -S '${basename(socket)}' -f /dev/null new-session -d 'sleep 30'`,
      (script) => ["/bin/sh", "-c", script],
      { cwd: dirname(socket), stdout: "ignore", stderr: "ignore" },
    );
    commandGroup = command.pid;
    await command.exited;
    await Bun.sleep(1_100);
    const server = remember(Number(await runTmux(socket, { args: ["display", "-p", "#{pid}"] })));
    // Later the user opens a window from a shell the session never touched; the
    // server hands it the marker it inherited.
    const env = { ...process.env, OTHERSIDE_PROCESS_GROUPS: undefined };
    const userWindow = remember(
      Number(
        await runTmux(socket, {
          args: ["new-window", "-d", "-P", "-F", "#{pane_pid}", "sleep 31"],
          env,
        }),
      ),
    );
    expect(userWindow).toBeGreaterThan(1);
    expect(readProcessTable()?.find((row) => row.pid === userWindow)?.parent).toBe(server);
    // The server is left running for the user's window, so nothing remains to wait for.
    const sweepStarted = performance.now();
    await stopAllProcessGroups();
    expect(performance.now() - sweepStarted).toBeLessThan(GROUP_GRACE_MS);
    expect(alive(userWindow)).toBe(true);
  },
  10_000,
);

test.skipIf(isWindows)(
  "a crashed runtime's recovery spares a live runtime it had launched, and its children",
  async () => {
    const home = scratch();
    const env = { ...process.env, HOME: home, OTHERSIDE_CONFIG_DIR: home };
    // Session A starts session B detached (nohup), and B starts a command of its own.
    const sessionB = `
      import { spawnShell } from ${JSON.stringify(execModule)};
      const child = spawnShell("sleep 30", { cwd: process.cwd() });
      console.log(child.pid);
      setInterval(() => {}, 1_000);
    `;
    const sessionA = `
      import { spawnShell } from ${JSON.stringify(execModule)};
      const launch = ${JSON.stringify(`nohup ${process.execPath} -e '__B__' > '${home}/b.out' 2>/dev/null & echo $!`)};
      const child = spawnShell(launch.replace("__B__", ${JSON.stringify(sessionB.replaceAll("'", "'\\''"))}), { cwd: process.cwd() });
      const reader = child.stdout.getReader();
      console.log("B", new TextDecoder().decode((await reader.read()).value).trim());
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
    const first = await reader.read();
    reader.releaseLock();
    const runtimeB = remember(Number(new TextDecoder().decode(first.value).match(/B (\d+)/)?.[1]));
    expect(runtimeB).toBeGreaterThan(1);
    let commandOfB = 0;
    const deadline = Date.now() + 4_000;
    while (!commandOfB && Date.now() < deadline) {
      await Bun.sleep(50);
      commandOfB = Number(
        await Bun.file(join(home, "b.out"))
          .text()
          .catch(() => ""),
      );
    }
    remember(commandOfB);
    expect(alive(runtimeB)).toBe(true);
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
    expect(alive(runtimeB)).toBe(true);
    expect(alive(commandOfB)).toBe(true);
  },
  12_000,
);
