import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// Recovery fixtures require POSIX process groups, signals, and shell job control.
const isWindows = process.platform === "win32";
const projectRoot = resolve(import.meta.dir, "../../../..");
const registryModule = join(projectRoot, "src/kernel/std/proc/process-groups/index.ts");

function readDiagnostics(home: string): string {
  const path = join(home, "debug", "global", "process-groups.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

test.skipIf(isWindows)(
  "startup with an unverifiable journal writes nothing to the terminal",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "process-recovery-silent-"));
    try {
      mkdirSync(join(home, "process-groups"), { mode: 0o700 });
      writeFileSync(join(home, "process-groups", "oversized.json"), "x".repeat(1_100_000), {
        mode: 0o600,
      });
      writeFileSync(join(home, "process-groups", "invalid.json"), "{}", { mode: 0o600 });
      const recovery = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { recoverAbandonedProcessGroups } from ${JSON.stringify(registryModule)}; await recoverAbandonedProcessGroups();`,
        ],
        {
          cwd: projectRoot,
          env: { ...process.env, HOME: home, OTHERSIDE_CONFIG_DIR: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await recovery.exited).toBe(0);
      expect(await new Response(recovery.stderr).text()).toBe("");
      expect(await new Response(recovery.stdout).text()).toBe("");
    } finally {
      removeScratch(home);
    }
  },
);

test.skipIf(isWindows)(
  "a killed subsystem harness recovers its foreground HTTP server on restart",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "process-crash-harness-"));
    const env = { ...process.env, HOME: home, OTHERSIDE_CONFIG_DIR: home };
    const foregroundModule = join(projectRoot, "src/engine/tools/builtins/foreground.ts");
    const shutdownModule = join(projectRoot, "src/kernel/std/proc/process-shutdown.ts");
    const harness = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { runForeground } from ${JSON.stringify(foregroundModule)};
    import { installProcessSignalHandlers } from ${JSON.stringify(shutdownModule)};
    installProcessSignalHandlers();
    const result = await runForeground("python3 -m http.server 0 & echo $!", 5000, process.cwd());
    console.log("SERVER", result.stdout.trim());
    console.log(result.processNotice);
    setInterval(() => {}, 1000);
  `,
      ],
      { cwd: projectRoot, env, stdout: "pipe", stderr: "pipe" },
    );
    let serverPid = 0;
    let serverStart: string | undefined;
    const reader = harness.stdout.getReader();
    const deadline = setTimeout(() => void reader.cancel(), 4_000);
    try {
      let output = "";
      while (!output.includes("stops when this agent ends")) {
        const next = await reader.read();
        if (next.done) throw new Error(`Harness did not report its server: ${output}`);
        output += new TextDecoder().decode(next.value);
      }
      serverPid = Number(output.match(/SERVER (\d+)/)?.[1]);
      expect(serverPid).toBeGreaterThan(1);
      serverStart = readProcessTable()?.find((row) => row.pid === serverPid)?.started;
      expect(serverStart).toBeString();
      harness.kill("SIGKILL");
      await harness.exited;
      expect(readProcessTable()?.some((row) => row.pid === serverPid && !row.zombie)).toBe(true);
      const recovery = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { recoverAbandonedProcessGroups } from ${JSON.stringify(registryModule)}; await recoverAbandonedProcessGroups();`,
        ],
        { cwd: projectRoot, env, stdout: "pipe", stderr: "pipe" },
      );
      expect(await recovery.exited).toBe(0);
      const diagnostics = await new Response(recovery.stderr).text();
      expect(
        readProcessTable()?.some((row) => row.pid === serverPid && !row.zombie),
        diagnostics,
      ).toBe(false);
    } finally {
      clearTimeout(deadline);
      await reader.cancel();
      if (harness.exitCode === null) {
        harness.kill("SIGTERM");
        await harness.exited;
      }
      if (
        serverPid > 1 &&
        readProcessTable()?.some((row) => row.pid === serverPid && row.started === serverStart)
      ) {
        try {
          process.kill(serverPid, "SIGKILL");
        } catch {}
      }
      removeScratch(home);
    }
  },
  8_000,
);

for (const scenario of ["matching", "reused-pid", "live-owner"] as const) {
  test.skipIf(isWindows)(
    `crash recovery verifies ownership before signaling (${scenario})`,
    async () => {
      const home = mkdtempSync(join(tmpdir(), "process-recovery-"));
      const owner = Bun.spawn(["sleep", "300"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      const sleeper = Bun.spawn(["sleep", "300"], {
        detached: true,
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        const table = readProcessTable();
        const runtime = table?.find((row) => row.pid === owner.pid);
        const member = table?.find((row) => row.pid === sleeper.pid);
        if (!runtime || !member) throw new Error("Missing test process identity");
        if (scenario !== "live-owner") {
          owner.kill("SIGKILL");
          await owner.exited;
        }
        const started = scenario === "reused-pid" ? "different start time" : member.started;
        mkdirSync(join(home, "process-groups"), { mode: 0o700 });
        writeFileSync(
          join(home, "process-groups", "test-runtime.json"),
          JSON.stringify({
            version: 1,
            runtime: { pid: runtime.pid, started: runtime.started },
            groups: [
              {
                pgid: sleeper.pid,
                ownerId: null,
                sessionId: "test-session",
                startedAt: Date.now(),
                command: "sleep 300",
                leaderStart: started,
                members: [{ pid: sleeper.pid, started }],
              },
            ],
          }),
          { mode: 0o600 },
        );
        const recovery = Bun.spawn(
          [
            process.execPath,
            "-e",
            `import { recoverAbandonedProcessGroups } from ${JSON.stringify(registryModule)}; await recoverAbandonedProcessGroups();`,
          ],
          {
            cwd: projectRoot,
            env: {
              ...process.env,
              HOME: home,
              OTHERSIDE_CONFIG_DIR: home,
              OTHERSIDE_DEBUG_PROCESS_GROUPS: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(await recovery.exited).toBe(0);
        expect(await new Response(recovery.stderr).text()).toBe("");
        const diagnostics = readDiagnostics(home);
        const survivors = readProcessTable();
        expect(survivors).not.toBeNull();
        expect(survivors?.some((row) => row.pid === sleeper.pid && !row.zombie)).toBe(
          scenario !== "matching",
        );
        if (scenario === "reused-pid")
          expect(diagnostics).toContain("No matching process identity");
      } finally {
        if (owner.exitCode === null) owner.kill("SIGKILL");
        if (sleeper.exitCode === null) sleeper.kill("SIGKILL");
        await Promise.all([owner.exited, sleeper.exited]);
        removeScratch(home);
      }
    },
  );
}

test.skipIf(isWindows)(
  "the startup sweep reads the process table once however many journals it finds",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "process-recovery-shared-"));
    try {
      const directory = join(home, "process-groups");
      mkdirSync(directory, { mode: 0o700 });
      for (let index = 0; index < 20; index += 1) {
        writeFileSync(
          join(directory, `ended-${index}.json`),
          JSON.stringify({
            version: 1,
            runtime: { pid: 2_000_000 + index, started: "Thu Jan  1 00:00:00 1970" },
            groups: [],
          }),
          { mode: 0o600 },
        );
      }
      // Count every `ps` the sweep starts through a PATH shim that records and delegates.
      const shim = join(home, "bin");
      mkdirSync(shim);
      const tally = join(home, "ps-calls");
      writeFileSync(join(shim, "ps"), `#!/bin/sh\necho x >> '${tally}'\nexec /bin/ps "$@"\n`, {
        mode: 0o755,
      });
      const recovery = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { recoverAbandonedProcessGroups } from ${JSON.stringify(registryModule)}; await recoverAbandonedProcessGroups();`,
        ],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            HOME: home,
            OTHERSIDE_CONFIG_DIR: home,
            PATH: `${shim}:${process.env.PATH}`,
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      expect(await recovery.exited).toBe(0);
      const calls = existsSync(tally) ? readFileSync(tally, "utf8").trim().split("\n").length : 0;
      expect(calls).toBeLessThanOrEqual(2);
    } finally {
      removeScratch(home);
    }
  },
);
