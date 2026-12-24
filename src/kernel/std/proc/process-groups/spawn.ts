import { randomUUID } from "node:crypto";
import type { Subprocess } from "bun";
import { isWindows } from "../platform.ts";
import { GROUP_MARKER_ENV } from "./constants.ts";
import { createProcessExitGate, registerProcessGroup } from "./index.ts";
import type { GroupOwnership } from "./types.ts";

type Writable = Bun.Spawn.Writable;
type Readable = Bun.Spawn.Readable;
type OwnedSpawnOptions<In extends Writable, Out extends Readable, Err extends Readable> = Omit<
  Bun.Spawn.SpawnOptions<In, Out, Err>,
  "detached"
>;

// The leader stops itself before running anything, so the registry records its
// identity before a descendant can exist, then `exec` keeps the same pid.
const SELF_STOPPING_EXEC = 'kill -STOP $$; exec "$@"';

/**
 * Starts `argv` as a process group the runtime owns: stopped by its owner, by the
 * session's end, by the shutdown sweep, and by the next start after a crash. Every
 * descendant inherits a marker naming the group, so one that leaves it stays ours.
 * `argv` must stop itself before executing anything (see `spawnOwnedProcess`).
 */
export function spawnSelfStoppingGroup<
  In extends Writable,
  Out extends Readable,
  Err extends Readable,
>(
  argv: string[],
  options: OwnedSpawnOptions<In, Out, Err>,
  ownership: GroupOwnership & { exitGate?: string | undefined } = {},
): Subprocess<In, Out, Err> {
  const marker = randomUUID();
  const child = Bun.spawn(argv, {
    ...options,
    env: {
      ...(options.env ?? process.env),
      // Only this group's marker: one this runtime inherited names another runtime's group.
      [GROUP_MARKER_ENV]: marker,
    },
    detached: !isWindows(),
    windowsHide: true,
  });
  const onLeaderExit = registerProcessGroup(child.pid, {
    ...ownership,
    marker,
    command: ownership.command ?? argv.join(" "),
  });
  void child.exited.then(onLeaderExit);
  return child;
}

function quoteForShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Wraps a POSIX shell script so its leader stops before running anything and
 * stops again at exit, letting the registry record every descendant before the
 * leader is gone. Null when no gate exists (Windows), where the script runs as is.
 */
export function gatedShellScript(script: string): { script: string; exitGate?: string } {
  const exitGate = createProcessExitGate();
  if (!exitGate) return { script };
  const exitTrap = `__otherside_status=$?; trap - EXIT; : > ${quoteForShell(exitGate)}; kill -STOP $$; exit $__otherside_status`;
  return {
    script: `trap ${quoteForShell(exitTrap)} EXIT\nkill -STOP $$\n${script}`,
    exitGate,
  };
}

/**
 * Runs a shell script as an owned group, with the exit gate that captures a
 * child it leaves running. `shellArgv` turns the gated script into the argv
 * of the shell that runs it.
 */
export function spawnOwnedShell<In extends Writable, Out extends Readable, Err extends Readable>(
  script: string,
  shellArgv: (script: string) => string[],
  options: OwnedSpawnOptions<In, Out, Err>,
  ownership: GroupOwnership = {},
): Subprocess<In, Out, Err> {
  const gated = gatedShellScript(script);
  return spawnSelfStoppingGroup(shellArgv(gated.script), options, {
    ...ownership,
    command: ownership.command ?? script,
    exitGate: gated.exitGate,
  });
}

/** Starts any executable as an owned process group (see `spawnSelfStoppingGroup`). */
export function spawnOwnedProcess<In extends Writable, Out extends Readable, Err extends Readable>(
  argv: string[],
  options: OwnedSpawnOptions<In, Out, Err>,
  ownership: GroupOwnership = {},
): Subprocess<In, Out, Err> {
  const command = ownership.command ?? argv.join(" ");
  if (isWindows()) return spawnSelfStoppingGroup(argv, options, { ...ownership, command });
  return spawnSelfStoppingGroup(["/bin/sh", "-c", SELF_STOPPING_EXEC, "sh", ...argv], options, {
    ...ownership,
    command,
  });
}

/**
 * Starts a shell script the user asked to keep running past the session (`!&`).
 * It is never journaled, carries no ownership marker and runs in a session of its
 * own, so no stop, shutdown sweep or crash recovery ever reaches it. Its output
 * is discarded; the returned pid is the only handle. Model-started processes never
 * come through here.
 */
export function spawnUserDetachedShell(
  script: string,
  shellArgv: (script: string) => string[],
  cwd: string,
): number {
  const env = { ...process.env };
  delete env[GROUP_MARKER_ENV];
  const child = Bun.spawn(shellArgv(script), {
    cwd,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    windowsHide: true,
  });
  child.unref();
  return child.pid;
}
