import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { GROUP_GRACE_MS } from "./constants.ts";

// Windows has no process groups to signal, and ending a process leaves the ones it
// started running: a stopped shell would leave its server behind. The system's own
// tool walks the tree from the parent, which must still be there for it to be found.
function treeEnd(pid: number): [string, string[]] {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return [win32.join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]];
}

function endable(pid: number): boolean {
  return pid > 1 && pid !== process.pid;
}

/** Ends a process and everything below it, for paths that cannot yield (exit). */
export function endProcessTreeSync(pid: number): void {
  if (!endable(pid)) return;
  const [command, args] = treeEnd(pid);
  spawnSync(command, args, { stdio: "ignore", windowsHide: true, timeout: GROUP_GRACE_MS });
}

/** Ends a process and everything below it without blocking the event loop. */
export function endProcessTree(pid: number): Promise<void> {
  if (!endable(pid)) return Promise.resolve();
  const [command, args] = treeEnd(pid);
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: "ignore",
      windowsHide: true,
      timeout: GROUP_GRACE_MS,
    });
    child.on("error", () => resolve());
    child.on("close", () => resolve());
  });
}
