import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDetachedCommand } from "@/engine/queue/turn/bash-input.ts";
import { runTypedCommand } from "@/engine/queue/turn/typed-command.ts";
import { startSandboxMonitor, stopSandboxMonitor } from "@/engine/sandbox/monitor.ts";
import { fireEntry } from "@/kernel/hooks/exec.ts";
import { getServer, shutdownAll } from "@/kernel/lsp/client.ts";
import { StdioTransport } from "@/kernel/mcp/transport/stdio.ts";
import { listProcessGroups, stopAllProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { expandShellPrefix } from "@/kernel/std/proc/shell-prefix.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";

// Every session helper below starts a shell whose child records its pid and sleeps;
// these cases need POSIX shells, process groups and signals.
const isWindows = process.platform === "win32";
const directories: string[] = [];
const sleepers = new Set<number>();

afterEach(async () => {
  for (const pid of sleepers) {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  sleepers.clear();
  resetShellSnapshotForTests();
  for (const directory of directories.splice(0)) removeScratch(directory);
});

function alive(pid: number): boolean {
  return readProcessTable()?.some((row) => row.pid === pid && !row.zombie) ?? false;
}

function pidFile(): string {
  const directory = mkdtempSync(join(tmpdir(), "owned-helper-"));
  directories.push(directory);
  return join(directory, "pid");
}

async function recordedPid(path: string): Promise<number> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      const pid = Number(readFileSync(path, "utf8").trim());
      if (pid > 1) {
        sleepers.add(pid);
        return pid;
      }
    } catch {}
    await Bun.sleep(20);
  }
  throw new Error("The helper never recorded its child");
}

// A child that outlives its shell: started in the background with its output detached.
function leftoverSleeper(path: string): string {
  return `sleep 30 >/dev/null 2>&1 & echo $! > '${path}'`;
}

test.skipIf(isWindows)("a hook's leftover child is stopped with the session", async () => {
  const path = pidFile();
  const outcome = await fireEntry(
    { matcher: "", command: leftoverSleeper(path) },
    {
      kind: "stop",
      ctx: {
        sessionId: "test-session",
        transcriptPath: "/fictional/test-session.jsonl",
        cwd: "/fictional/project",
      },
    },
    2_000,
  );
  expect(outcome.kind).toBe("ok");
  const pid = await recordedPid(path);
  expect(alive(pid)).toBe(true);
  await stopAllProcessGroups();
  expect(alive(pid)).toBe(false);
});

test.skipIf(isWindows)("a hook that times out takes its whole tree with it", async () => {
  const path = pidFile();
  const outcome = await fireEntry(
    { matcher: "", command: `sleep 30 & echo $! > '${path}'; wait` },
    {
      kind: "stop",
      ctx: {
        sessionId: "test-session",
        transcriptPath: "/fictional/test-session.jsonl",
        cwd: "/fictional/project",
      },
    },
    300,
  );
  expect(outcome.kind).toBe("timeout");
  expect(alive(await recordedPid(path))).toBe(false);
});

test.skipIf(isWindows)("a `!` command's leftover child is stopped with the session", async () => {
  const path = pidFile();
  const { run } = await runTypedCommand(
    leftoverSleeper(path),
    {
      provider: "anthropic",
      model: "claude-sonnet-5",
      effort: null,
      permissionMode: "default",
      sessionId: "test-session",
      cwd: tmpdir(),
    },
    { callId: "typed-leftover", onProgress: () => {}, onInterrupt: () => {} },
  );
  expect(run.exitCode).toBe(0);
  const pid = await recordedPid(path);
  expect(alive(pid)).toBe(true);
  await stopAllProcessGroups();
  expect(alive(pid)).toBe(false);
});

test.skipIf(isWindows)("a skill's shell expansion leaves nothing behind its timeout", async () => {
  const path = pidFile();
  await expandShellPrefix(`!\`sleep 30 & echo $! > '${path}'; wait\``, {
    cwd: tmpdir(),
    timeoutMs: 300,
  });
  const pid = await recordedPid(path);
  await Bun.sleep(1_700);
  expect(alive(pid)).toBe(false);
});

test.skipIf(isWindows)(
  "closing an MCP stdio server stops the server's children",
  async () => {
    const path = pidFile();
    const script = `
    Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const child = Bun.spawn(["sh", "-c", "sleep 30 & echo $! > '${path}'; wait"]);
    for await (const chunk of Bun.stdin.stream()) {
      for (const line of new TextDecoder().decode(chunk).split("\\n")) {
        if (!line) continue;
        const frame = JSON.parse(line);
        if (frame.id === undefined) continue;
        console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fixture", version: "1" } } }));
      }
    }
    void child;
  `;
    const client = await StdioTransport.spawn(
      {
        type: "stdio",
        command: process.execPath,
        args: ["--no-env-file", "-e", script],
        timeout: 2_000,
        env: { BASH_ENV: "", ENV: "" },
      },
      "lifecycle-fixture",
    );
    const pid = await recordedPid(path);
    expect(listProcessGroups().some((group) => group.command.includes("--no-env-file"))).toBe(true);
    client.close();
    const deadline = Date.now() + 2_500;
    while (alive(pid) && Date.now() < deadline) await Bun.sleep(50);
    expect(alive(pid)).toBe(false);
  },
  6_000,
);

test.skipIf(isWindows)(
  "shutting down language servers stops their children",
  async () => {
    const path = pidFile();
    const script = `
    Bun.spawn(["sh", "-c", "sleep 30 & echo $! > '${path}'; wait"]);
    let buffer = "";
    for await (const chunk of Bun.stdin.stream()) {
      buffer += new TextDecoder().decode(chunk);
      const body = buffer.slice(buffer.indexOf("\\r\\n\\r\\n") + 4);
      const frame = JSON.parse(body);
      buffer = "";
      if (frame.id === undefined) continue;
      const reply = JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { capabilities: {} } });
      process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\\r\\n\\r\\n" + reply);
    }
  `;
    const server = await getServer(
      {
        command: process.execPath,
        args: ["--no-env-file", "-e", script],
        languages: ["fixture"],
        extensions: [".fixture"],
        extensionToLanguage: { ".fixture": "fixture" },
      },
      tmpdir(),
    );
    expect(server).not.toBeNull();
    const pid = await recordedPid(path);
    shutdownAll();
    const deadline = Date.now() + 2_500;
    while (alive(pid) && Date.now() < deadline) await Bun.sleep(50);
    expect(alive(pid)).toBe(false);
  },
  6_000,
);

test.skipIf(process.platform !== "darwin")(
  "the sandbox violation monitor is an owned group the shutdown sweep stops",
  async () => {
    startSandboxMonitor();
    try {
      const monitor = listProcessGroups().find((group) => group.command.includes("log stream"));
      expect(monitor).toBeDefined();
      await stopAllProcessGroups();
      expect(alive(monitor!.pgid)).toBe(false);
    } finally {
      stopSandboxMonitor();
    }
  },
);

test.skipIf(isWindows)("a `!&` command is left running past the session on purpose", async () => {
  const path = pidFile();
  const run = startDetachedCommand(`sleep 30 & echo $! > '${path}'; wait`, tmpdir());
  expect(run.exitCode).toBe(0);
  expect(run.stdout).toContain("keeps running after this session ends");
  const pid = await recordedPid(path);
  expect(listProcessGroups().some((group) => group.members.has(pid))).toBe(false);
  await stopAllProcessGroups();
  expect(alive(pid)).toBe(true);
});
