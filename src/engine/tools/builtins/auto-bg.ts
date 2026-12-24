import { completeTask, startShellTask } from "@/engine/background/tasks/background.ts";
import { startPressureReap } from "@/engine/background/tasks/pressure-reap.ts";
import { startShellDeadline } from "@/engine/background/tasks/shell-deadline.ts";
import { watchForInteractiveWait } from "@/engine/background/tasks/stall-watchdog.ts";
import { backgroundTimeoutMs } from "@/engine/tools/_infra/command-analysis/timeouts.ts";
import type { OutputProgress, SpillBuffer } from "@/engine/tools/_infra/spill-buffer.ts";
import {
  type BackgroundShell,
  disposeShellStreams,
  killBackground,
  MAX_CONCURRENT,
  newShellId,
  newShellStreams,
  pruneExitedShells,
  runningShellCount,
  SHELLS,
} from "@/engine/tools/builtins/background.ts";
import {
  BACKGROUND_OUTPUT_LIMIT_NOTICE,
  createBackgroundOutputLimiter,
  MAX_BACKGROUND_OUTPUT_BYTES,
} from "@/engine/tools/builtins/background-output-limit.ts";
import { cleanupCwdFile } from "@/engine/tools/builtins/cwd.ts";
import {
  BASH_PROGRESS_INTERVAL_MS,
  drainStream,
  spawnShell,
  terminateShell,
} from "@/engine/tools/builtins/exec.ts";
import {
  type ForegroundResult,
  leftoverProcessNotice,
  runForeground,
} from "@/engine/tools/builtins/foreground.ts";
import {
  bashOutputCap,
  capHeadCombined,
  truncationMarker,
} from "@/engine/tools/builtins/output.ts";
import { formatDuration } from "@/kernel/std/text/format.ts";

const PROMOTED_RESULT_TAIL_CHARS = 2_000;

// Exit-time read matching the foreground drain's bounds: full text up to
// cap*4 code units, otherwise head (cap*2) + marker + tail (cap). Never
// re-materializes the whole spill file.
export function boundedStreamText(buffer: SpillBuffer): string {
  const cap = bashOutputCap();
  const parts = buffer.boundedSnapshot(cap * 2, cap);
  if (!parts.truncated) return parts.head;
  return parts.head + truncationMarker(parts.discardedBytes) + parts.tail;
}

// What moved a running command: its timeout passing, or the user.
export type BackgroundHandoffCause = "timeout" | "user";

export interface AutoBgOutcome {
  promoted: true;
  shellId: string;
  cause: BackgroundHandoffCause;
  /** Whether the command had printed anything by the time it was moved. */
  hadOutput: boolean;
  // How long the moved command may keep running in the background; absent, it
  // runs until it exits or is stopped.
  deadlineMs?: number;
}

export interface AutoBgEligibleSpawn {
  promoted: false;
  result: ForegroundResult;
}

export async function runForegroundWithAutoBg(opts: {
  command: string;
  displayCommand: string;
  parentToolCallId: string;
  timeoutMs: number;
  // At its timeout the command moves to the background instead of being killed.
  movesOnTimeout: boolean;
  signal?: AbortSignal | undefined;
  userBgSignaled?: Promise<void> | undefined;
  isSidechain?: boolean;
  ownerId?: string;
  sessionId?: string;
  onStdout?: (progress: OutputProgress) => void;
  originalCommand?: string;
  cwd: string;
  cwdFilePath?: string | null;
  login?: boolean | undefined;
}): Promise<AutoBgOutcome | AutoBgEligibleSpawn> {
  const originalCommand = opts.originalCommand ?? opts.command;
  const hasUserBgSignal = opts.userBgSignaled !== undefined;
  if (!opts.movesOnTimeout && !hasUserBgSignal) {
    const result = await runForeground(
      opts.command,
      opts.timeoutMs,
      opts.cwd,
      opts.signal,
      opts.onStdout,
      opts.login,
      { ownerId: opts.ownerId, sessionId: opts.sessionId, command: originalCommand },
    );
    return { promoted: false, result };
  }
  if (runningShellCount() >= MAX_CONCURRENT) {
    const result = await runForeground(
      opts.command,
      opts.timeoutMs,
      opts.cwd,
      opts.signal,
      opts.onStdout,
      opts.login,
      { ownerId: opts.ownerId, sessionId: opts.sessionId, command: originalCommand },
    );
    return { promoted: false, result };
  }
  const start = Date.now();
  const child = spawnShell(opts.command, { ...opts, command: originalCommand });
  const shellId = newShellId();
  const shell: BackgroundShell = {
    id: shellId,
    command: opts.displayCommand,
    startedAt: start,
    ...newShellStreams(shellId),
    status: "running",
    exitCode: null,
    child,
    cwd: opts.cwd,
    ...(opts.ownerId !== undefined ? { ownerId: opts.ownerId } : {}),
  };
  const onStdout = opts.onStdout;
  let outputOpen = true;
  let outputLimited = false;
  let terminationRequested = false;
  const terminate = (): void => {
    if (terminationRequested) return;
    terminationRequested = true;
    void terminateShell(child);
  };
  const stopOutput = (): void => {
    outputOpen = false;
  };
  const acceptChunk = createBackgroundOutputLimiter({
    maxBytes: MAX_BACKGROUND_OUTPUT_BYTES,
    onExceeded: () => {
      if (!outputOpen) return;
      outputLimited = true;
      shell.stderr.buffer.append(BACKGROUND_OUTPUT_LIMIT_NOTICE);
      terminate();
    },
  });
  shell.stopOutput = stopOutput;
  shell.terminate = terminate;
  const stdoutDrain = drainStream(child.stdout, {
    buffer: shell.stdout.buffer,
    ...(onStdout ? { onChunk: () => onStdout(shell.stdout.buffer.progress()) } : {}),
    acceptChunk: (chunk) => outputOpen && acceptChunk(chunk),
    childExited: child.exited,
  });
  const stderrDrain = drainStream(child.stderr, {
    buffer: shell.stderr.buffer,
    acceptChunk: (chunk) => outputOpen && acceptChunk(chunk),
    childExited: child.exited,
  });
  const progressTicker = onStdout
    ? setInterval(() => {
        if (outputOpen) onStdout(shell.stdout.buffer.progress());
      }, BASH_PROGRESS_INTERVAL_MS)
    : null;
  let aborted = false;
  const abort = (): void => {
    aborted = true;
    terminate();
  };
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  let resolveTimeoutPromotion: () => void = () => {};
  const races: Promise<"exit" | "promote" | "user">[] = [
    child.exited.then(() => "exit" as const),
    new Promise<"promote">((resolve) => {
      resolveTimeoutPromotion = () => resolve("promote");
    }),
  ];
  const killTimer = setTimeout(() => {
    if (opts.movesOnTimeout) {
      resolveTimeoutPromotion();
      return;
    }
    timedOut = true;
    terminate();
  }, opts.timeoutMs);
  if (opts.userBgSignaled) {
    races.push(opts.userBgSignaled.then(() => "user" as const));
  }
  const verdict = await Promise.race(races);
  if ((verdict === "promote" || verdict === "user") && !timedOut && !aborted && !outputLimited) {
    clearTimeout(killTimer);
    if (progressTicker) clearInterval(progressTicker);
    opts.signal?.removeEventListener("abort", abort);
    SHELLS.set(shellId, shell);
    startShellTask({
      shellId,
      command: originalCommand,
      displayCommand: opts.displayCommand,
      parentToolCallId: opts.parentToolCallId,
      ...(opts.isSidechain ? { isSidechain: true } : {}),
      ...(opts.ownerId !== undefined ? { ownerId: opts.ownerId } : {}),
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      startedAt: shell.startedAt,
    });
    const stopInteractiveWaitWatch = watchForInteractiveWait({
      taskId: shellId,
      toolUseId: opts.parentToolCallId,
    });
    shell.stopWatchdog = stopInteractiveWaitWatch;
    shell.stopPressureReap = startPressureReap({
      taskId: shellId,
      ownerId: opts.ownerId,
      kill: () => {
        killBackground(shellId);
      },
    });
    const deadlineMs = backgroundTimeoutMs(null);
    if (deadlineMs !== undefined) {
      shell.stopDeadline = startShellDeadline({
        taskId: shellId,
        limitMs: deadlineMs,
        kill: () => {
          killBackground(shellId);
        },
      });
    }
    void child.exited.then(async (code) => {
      stopInteractiveWaitWatch();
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
      const tail = (shell.stdout.buffer.memoryTail() + shell.stderr.buffer.memoryTail()).slice(
        -PROMOTED_RESULT_TAIL_CHARS,
      );
      completeTask(shellId, {
        content: tail.length > 0 ? tail : `(exit ${exit})`,
        isError: exit !== 0,
        exitCode: exit,
      });
      pruneExitedShells();
      cleanupCwdFile(opts.cwdFilePath ?? null);
    });
    return {
      promoted: true,
      shellId,
      cause: verdict === "user" ? "user" : "timeout",
      hadOutput: shell.stdout.buffer.length > 0 || shell.stderr.buffer.length > 0,
      ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    };
  }
  const exitFromChild = await child.exited;
  clearTimeout(killTimer);
  if (progressTicker) clearInterval(progressTicker);
  opts.signal?.removeEventListener("abort", abort);
  await Promise.all([stdoutDrain, stderrDrain]);
  if (terminationRequested) await terminateShell(child);
  const numericExit = typeof exitFromChild === "number" ? exitFromChild : -1;
  stopOutput();
  shell.exitCode = numericExit;
  const exitCode = aborted ? -1 : numericExit;
  const stdoutText = boundedStreamText(shell.stdout.buffer);
  const realStderr = boundedStreamText(shell.stderr.buffer);
  const notice = outputLimited
    ? BACKGROUND_OUTPUT_LIMIT_NOTICE
    : aborted
      ? "Interrupted by user"
      : timedOut
        ? `Command timed out after ${formatDuration(opts.timeoutMs)}`
        : null;
  const stderrText = outputLimited
    ? realStderr
    : notice
      ? realStderr.length > 0
        ? `${notice} ${realStderr}`
        : notice
      : realStderr;
  disposeShellStreams(shell);
  const capped = capHeadCombined(stdoutText, stderrText);
  return {
    promoted: false,
    result: {
      exitCode,
      stdout: capped.stdout,
      stderr: capped.stderr,
      stdoutRaw: stdoutText,
      stderrRaw: stderrText,
      stdoutTruncated: capped.stdoutTruncated,
      stderrTruncated: capped.stderrTruncated,
      timedOut,
      elapsedMs: Date.now() - start,
      processNotice: terminationRequested ? undefined : await leftoverProcessNotice(child.pid),
    },
  };
}
