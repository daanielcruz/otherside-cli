import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readProcessTable } from "@/kernel/std/proc/process-groups/table.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

function expectedExitCode(cause: string): number {
  if (cause === "SIGTERM") return 143;
  if (cause === "SIGHUP") return 129;
  if (cause === "SIGINT") return 130;
  if (cause === "quit") return 0;
  return 1;
}

// The shutdown fixtures require POSIX shells, signals, and process-group identities.
const isWindows = process.platform === "win32";
const projectRoot = resolve(import.meta.dir, "../../../..");
const execModule = join(projectRoot, "src/engine/tools/builtins/exec.ts");
const shutdownModule = join(projectRoot, "src/kernel/std/proc/process-shutdown.ts");

for (const cause of ["SIGTERM", "SIGHUP", "SIGINT", "exception", "rejection", "quit"] as const) {
  test.skipIf(isWindows)(
    `session shutdown sweeps its process tree on ${cause}`,
    async () => {
      const home = mkdtempSync(join(tmpdir(), "process-shutdown-"));
      const script = `
      import { spawnShell } from ${JSON.stringify(execModule)};
      import { installProcessSignalHandlers, registerTerminalRestorer, requestProcessExit, setShutdownFarewell } from ${JSON.stringify(shutdownModule)};
      installProcessSignalHandlers(() => console.log("STOPPING"));
      setShutdownFarewell(() => "FAREWELL\\n");
      registerTerminalRestorer(() => console.log("RESTORED"));
      const child = spawnShell(${JSON.stringify("sh -c 'trap \"\" TERM; echo $$; sleep 300' & wait")}, { cwd: process.cwd() });
      const reader = child.stdout.getReader();
      const { value } = await reader.read();
      console.log("READY", child.pid, new TextDecoder().decode(value).trim());
      for await (const _ of Bun.stdin.stream()) {
        if (${JSON.stringify(cause)} === "exception") setTimeout(() => { throw new Error("test crash"); }, 0);
        if (${JSON.stringify(cause)} === "rejection") void Promise.reject(new Error("test rejection"));
        if (${JSON.stringify(cause)} === "quit") void requestProcessExit(0);
      }
    `;
      const child = Bun.spawn([process.execPath, "-e", script], {
        cwd: projectRoot,
        env: { ...process.env, HOME: home, OTHERSIDE_CONFIG_DIR: home },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = child.stdout.getReader();
      const deadline = setTimeout(() => void reader.cancel(), 4_000);
      let output = "";
      const ownedPids: number[] = [];
      try {
        while (!output.includes("READY")) {
          const next = await reader.read();
          if (next.done) throw new Error(`Shutdown fixture did not become ready: ${output}`);
          output += new TextDecoder().decode(next.value);
        }
        ownedPids.push(...output.trim().split(/\s+/).slice(1).map(Number));
        expect(ownedPids.every((pid) => pid > 1)).toBe(true);
        const started = Date.now();
        if (cause === "SIGTERM" || cause === "SIGHUP" || cause === "SIGINT") child.kill(cause);
        else child.stdin.write("go\n");
        const status = await child.exited;
        expect(status).toBe(expectedExitCode(cause));
        expect(Date.now() - started).toBeLessThan(2_500);
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          output += new TextDecoder().decode(next.value);
        }
        const ending = output.split("\n").filter((line) => /^[A-Z]+$/.test(line));
        expect(ending).toEqual(["RESTORED", "FAREWELL", "STOPPING"]);
        const table = readProcessTable();
        expect(table).not.toBeNull();
        expect(table?.some((row) => ownedPids.includes(row.pid) && !row.zombie)).toBe(false);
      } finally {
        clearTimeout(deadline);
        await reader.cancel();
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
        for (const pid of ownedPids) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        removeScratch(home);
      }
    },
    6_000,
  );
}
