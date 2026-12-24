import type { Subprocess } from "bun";
import {
  type CancelTaskTreeOptions,
  cancelTaskTree,
  completeTask,
  get as getTask,
  passCommandToOwner,
  SHELL_OUTPUT_TAIL_CAP,
  startShellTask,
  taskRunRef,
} from "@/engine/background/tasks/background.ts";
import type { CommandStarter } from "@/engine/background/tasks/notification.ts";
import {
  getTaskSpillPath,
  resolveTaskLogPath,
  taskResultArchiveBanner,
  taskResultCharacterBudget,
} from "@/engine/background/tasks/output-files.ts";
import { startPressureReap } from "@/engine/background/tasks/pressure-reap.ts";
import { startShellDeadline } from "@/engine/background/tasks/shell-deadline.ts";
import { watchForInteractiveWait } from "@/engine/background/tasks/stall-watchdog.ts";
import { SpillBuffer } from "@/engine/tools/_infra/spill-buffer.ts";
import {
  BACKGROUND_OUTPUT_LIMIT_NOTICE,
  createBackgroundOutputLimiter,
  MAX_BACKGROUND_OUTPUT_BYTES,
} from "@/engine/tools/builtins/background-output-limit.ts";
import {
  drainStream,
  makeTaskLogAppender,
  spawnShell,
  terminateShell,
} from "@/engine/tools/builtins/exec.ts";
import { generateTaskId } from "@/kernel/std/id.ts";
import { isEnvTruthy } from "@/kernel/std/proc/env.ts";
import {
  setProcessGroupOwner,
  stopConversationProcessGroups,
  stopGroupsForOwner,
} from "@/kernel/std/proc/process-groups/index.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

export const MAX_CONCURRENT = 10;
const RETAINED_EXITED = 50;

// A session that forbids background shells runs an explicit background request
// in the foreground and lets a command time out instead of handing it off.
export function backgroundShellsDisabled(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS) ||
    isEnvTruthy(process.env.OTHERSIDE_DISABLE_BACKGROUND_TASKS)
  );
}

export function runsMainBashInBackground(mainAgent = true): boolean {
  if (!mainAgent || backgroundShellsDisabled()) return false;
  const runtime = getRuntimeKind();
  return runtime === "interactive" || runtime === "acp";
}

export interface ShellStream {
  buffer: SpillBuffer;
  cursor: number;
}

export interface BackgroundShell {
  id: string;
  command: string;
  startedAt: number;
  stdout: ShellStream;
  stderr: ShellStream;
  status: "running" | "exited";
  exitCode: number | null;
  child: Subprocess<"ignore", "pipe", "pipe"> | null;
  /** The directory an agent's command was started in. */
  cwd?: string;
  ownerId?: string;
  stopOutput?: () => void;
  stopWatchdog?: () => void;
  stopPressureReap?: () => void;
  stopDeadline?: () => void;
  terminate?: () => void;
  stop?: (options: CancelTaskTreeOptions) => CancelTaskTreeOptions | undefined;
}

export const SHELLS = new Map<string, BackgroundShell>();

export function newShellId(): string {
  return generateTaskId("b");
}

export function newShellStreams(id: string): { stdout: ShellStream; stderr: ShellStream } {
  return {
    stdout: {
      buffer: new SpillBuffer({ path: getTaskSpillPath({ taskId: id, stream: "stdout" }) }),
      cursor: 0,
    },
    stderr: {
      buffer: new SpillBuffer({ path: getTaskSpillPath({ taskId: id, stream: "stderr" }) }),
      cursor: 0,
    },
  };
}

export function disposeShellStreams(shell: BackgroundShell): void {
  shell.stopOutput?.();
  shell.stopWatchdog?.();
  shell.stopPressureReap?.();
  shell.stopDeadline?.();
  shell.stdout.buffer.dispose();
  shell.stderr.buffer.dispose();
}

export function runningShellCount(): number {
  let count = 0;
  for (const shell of SHELLS.values()) {
    if (shell.status === "running") count++;
  }
  return count;
}

export function pruneExitedShells(): void {
  const exited: string[] = [];
  for (const [id, shell] of SHELLS) {
    if (shell.status === "exited") exited.push(id);
  }
  for (let i = 0; i < exited.length - RETAINED_EXITED; i++) {
    const id = exited[i];
    if (id === undefined) continue;
    const shell = SHELLS.get(id);
    if (shell) disposeShellStreams(shell);
    SHELLS.delete(id);
  }
}

/**
 * What a Monitor attaches to the shell it runs: the shell's stdout feeds it,
 * when the shell ends it hands back the lines still waiting for an event, and
 * a stop of the shell ends it at once, so nothing is told after the stop.
 */
export interface ShellWatch {
  accept(chunk: string): void;
  finish(): string | undefined;
  stop(): void;
}

interface SpawnBackgroundInput {
  execCommand: string;
  command: string;
  displayCommand: string;
  parentToolCallId: string;
  isSidechain?: boolean;
  ownerId?: string;
  sessionId?: string;
  cwd: string;
  login?: boolean | undefined;
  // How long the shell may run before it is stopped at its deadline; absent,
  // it runs until it exits or is stopped.
  timeoutMs?: number;
  // A Monitor's shell: its output is watched, so it is never waiting on a prompt.
  watch?: (shellId: string) => ShellWatch;
}

export function spawnBackground(input: SpawnBackgroundInput): { id: string } | { error: string } {
  if (runningShellCount() >= MAX_CONCURRENT) {
    return { error: `background shell cap reached (${MAX_CONCURRENT} concurrent)` };
  }
  const child = spawnShell(input.execCommand, { ...input, command: input.command });
  const id = newShellId();
  const shell: BackgroundShell = {
    id,
    command: input.displayCommand,
    startedAt: Date.now(),
    ...newShellStreams(id),
    status: "running",
    exitCode: null,
    child,
    cwd: input.cwd,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
  };
  SHELLS.set(id, shell);
  const watch = input.watch?.(id);
  startShellTask({
    shellId: id,
    command: input.command,
    displayCommand: input.displayCommand,
    parentToolCallId: input.parentToolCallId,
    ...(input.isSidechain ? { isSidechain: true } : {}),
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    startedAt: shell.startedAt,
    ...(watch !== undefined ? { isMonitor: true } : {}),
  });
  if (watch === undefined) {
    shell.stopWatchdog = watchForInteractiveWait({
      taskId: id,
      toolUseId: input.parentToolCallId,
    });
  }
  shell.stopPressureReap = startPressureReap({
    taskId: id,
    ownerId: input.ownerId,
    kill: () => {
      killBackground(id);
    },
  });
  if (input.timeoutMs !== undefined) {
    shell.stopDeadline = startShellDeadline({
      taskId: id,
      limitMs: input.timeoutMs,
      kill: () => {
        killBackground(id);
      },
    });
  }
  const log = makeTaskLogAppender(resolveTaskLogPath(id));
  let outputOpen = true;
  let terminationRequested = false;
  let outputClosed = false;
  const stopOutput = (): void => {
    outputOpen = false;
    if (outputClosed) return;
    outputClosed = true;
    log.close();
  };
  const terminate = (): void => {
    watch?.stop();
    if (terminationRequested) return;
    terminationRequested = true;
    void terminateShell(child);
  };
  const acceptChunk = createBackgroundOutputLimiter({
    maxBytes: MAX_BACKGROUND_OUTPUT_BYTES,
    onExceeded: () => {
      if (!outputOpen) return;
      shell.stderr.buffer.append(BACKGROUND_OUTPUT_LIMIT_NOTICE);
      log.queueChunk(`\n${BACKGROUND_OUTPUT_LIMIT_NOTICE}\n`);
      terminate();
    },
  });
  shell.stopOutput = stopOutput;
  shell.terminate = terminate;
  const stdoutDrain = drainStream(child.stdout, {
    buffer: shell.stdout.buffer,
    onChunk: (chunk) => {
      log.queueChunk(chunk);
      watch?.accept(chunk);
    },
    acceptChunk: (chunk) => outputOpen && acceptChunk(chunk),
    childExited: child.exited,
  });
  const stderrDrain = drainStream(child.stderr, {
    buffer: shell.stderr.buffer,
    onChunk: log.queueChunk,
    acceptChunk: (chunk) => outputOpen && acceptChunk(chunk),
    childExited: child.exited,
  });
  void child.exited.then(async (code) => {
    shell.stopWatchdog?.();
    delete shell.stopWatchdog;
    shell.stopPressureReap?.();
    delete shell.stopPressureReap;
    shell.stopDeadline?.();
    delete shell.stopDeadline;
    await Promise.allSettled([stdoutDrain, stderrDrain]);
    stopOutput();
    shell.status = "exited";
    shell.exitCode = typeof code === "number" ? code : -1;
    const exit = typeof code === "number" ? code : -1;
    const content = boundedCompletionContent(shell);
    const producedOutput = shell.stdout.buffer.length > 0;
    const lastEvent = watch?.finish();
    completeTask(id, {
      content: content.length > 0 ? content : `(exit ${exit})`,
      isError: exit !== 0,
      exitCode: exit,
      ...(watch !== undefined
        ? { monitorEnding: { producedOutput, ...(lastEvent !== undefined ? { lastEvent } : {}) } }
        : {}),
    });
    pruneExitedShells();
  });
  return { id };
}

// Task records retain only the model-facing suffix. The complete stream stays
// in the .log file, while each in-memory stream tail is larger than the maximum
// result-message budget.
function boundedCompletionContent(shell: BackgroundShell): string {
  const totalLength = shell.stdout.buffer.length + shell.stderr.buffer.length;
  const characterBudget = taskResultCharacterBudget();
  if (totalLength <= characterBudget) {
    return shell.stdout.buffer.snapshot() + shell.stderr.buffer.snapshot();
  }

  const archiveBanner = taskResultArchiveBanner(shell.id);
  const retainedSuffix = (
    shell.stdout.buffer.memoryTail() + shell.stderr.buffer.memoryTail()
  ).slice(archiveBanner.length - characterBudget);
  return archiveBanner.concat(retainedSuffix);
}

export interface BashSummary {
  id: string;
  command: string;
  status: "running" | "exited";
  exitCode: number | null;
  startedAt: number;
}

export function listBackground(): BashSummary[] {
  return [...SHELLS.entries()].map(([id, s]) => ({
    id,
    command: s.command,
    status: s.status,
    exitCode: s.exitCode,
    startedAt: s.startedAt,
  }));
}

export function pollBackground(
  shellId: string,
  filter: string | null,
): { stdout: string; stderr: string; status: string; exitCode: number | null } | { error: string } {
  const shell = SHELLS.get(shellId);
  if (!shell) return { error: `no background shell \`${shellId}\`` };
  const drainNew = (s: ShellStream): string => {
    const end = s.buffer.length;
    if (s.cursor >= end) return "";
    const out = s.buffer.readFrom(s.cursor, SHELL_OUTPUT_TAIL_CAP);
    s.cursor = end;
    return out;
  };
  const filterLines = (s: string): string => {
    if (filter == null) return s;
    return s
      .split("\n")
      .filter((l) => l.includes(filter))
      .map((l) => `${l}\n`)
      .join("");
  };
  return {
    stdout: filterLines(drainNew(shell.stdout)),
    stderr: filterLines(drainNew(shell.stderr)),
    status: shell.status,
    exitCode: shell.exitCode,
  };
}

export function killBackground(
  shellId: string,
): { ok: true; stopped: Promise<void> } | { error: string } {
  const shell = SHELLS.get(shellId);
  if (!shell) return { error: `no background shell \`${shellId}\`` };
  SHELLS.delete(shellId);
  shell.terminate?.();
  const stopped = shell.child ? terminateShell(shell.child) : Promise.resolve();
  shell.status = "exited";
  disposeShellStreams(shell);
  return { ok: true, stopped };
}

interface SourceShellInput {
  id: string;
  displayCommand: string;
  parentToolCallId: string;
  isSidechain?: boolean;
  ownerId?: string | undefined;
  sessionId?: string | undefined;
  /** Ends the source; a stop of the task calls it. */
  close: () => void;
}

/**
 * A Monitor source that is no process, such as a socket: it is listed, logged
 * and stopped like a background shell. What it receives goes to its output
 * file through `record`.
 */
export function registerSourceShell(
  input: SourceShellInput,
): { record: (text: string) => void } | { error: string } {
  if (runningShellCount() >= MAX_CONCURRENT) {
    return { error: `background shell cap reached (${MAX_CONCURRENT} concurrent)` };
  }
  const log = makeTaskLogAppender(resolveTaskLogPath(input.id));
  const shell: BackgroundShell = {
    id: input.id,
    command: input.displayCommand,
    startedAt: Date.now(),
    ...newShellStreams(input.id),
    status: "running",
    exitCode: null,
    child: null,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    stopOutput: log.close,
    terminate: input.close,
  };
  SHELLS.set(input.id, shell);
  startShellTask({
    shellId: input.id,
    command: input.displayCommand,
    displayCommand: input.displayCommand,
    parentToolCallId: input.parentToolCallId,
    ...(input.isSidechain ? { isSidechain: true } : {}),
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    startedAt: shell.startedAt,
    isMonitor: true,
  });
  return {
    record: (text) => {
      shell.stdout.buffer.append(text);
      log.queueChunk(text);
    },
  };
}

export function cleanupConversationShells(sessionId: string): Promise<void> {
  const visibleGroups = new Set<number>();
  for (const shell of SHELLS.values()) {
    if (shell.child) visibleGroups.add(shell.child.pid);
  }
  return stopConversationProcessGroups(sessionId, visibleGroups);
}

export function stopBackgroundShell(
  shellId: string,
  options: CancelTaskTreeOptions,
): { ok: true; stopped: Promise<void> } | { error: string } {
  const customOptions = SHELLS.get(shellId)?.stop?.(options);
  const killed = killBackground(shellId);
  if ("error" in killed) return killed;
  const task = getTask(shellId);
  if (task?.status === "running") {
    cancelTaskTree(taskRunRef(task), customOptions ?? options);
  }
  return killed;
}

/**
 * Moves a running command to `ownerId`, the main conversation when undefined: its
 * processes, its task and what stops it under memory pressure change hands together.
 */
export function passShellToOwner(
  shellId: string,
  ownerId: string | undefined,
  startedBy: CommandStarter,
): void {
  const shell = SHELLS.get(shellId);
  if (shell?.status !== "running") return;
  if (ownerId === undefined) delete shell.ownerId;
  else shell.ownerId = ownerId;
  if (shell.child !== null) setProcessGroupOwner(shell.child.pid, ownerId);
  shell.stopPressureReap?.();
  shell.stopPressureReap = startPressureReap({
    taskId: shellId,
    ownerId,
    kill: () => {
      killBackground(shellId);
    },
  });
  passCommandToOwner(shellId, ownerId, startedBy);
}

// An agent's commands end with its run, through the same stop an explicit one takes.
export function killShellsForOwner(ownerId: string): number {
  const killed = stopGroupsForOwner(ownerId);
  for (const [id, shell] of [...SHELLS.entries()]) {
    if (shell.ownerId !== ownerId) continue;
    stopBackgroundShell(id, {
      reason: "(killed: owning agent finished)",
      suppressRootNotification: true,
    });
  }
  return killed;
}
