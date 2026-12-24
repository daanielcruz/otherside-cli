import {
  appendShellOutput,
  type CancelTaskTreeOptions,
  completeTask,
  removeTask,
  setShellTaskStarted,
  startShellTask,
} from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import { buildBackgroundShellReceipt } from "@/engine/background/tasks/notification.ts";
import { resolveTaskLogPath } from "@/engine/background/tasks/output-files.ts";
import { startPressureReap } from "@/engine/background/tasks/pressure-reap.ts";
import { watchForInteractiveWait } from "@/engine/background/tasks/stall-watchdog.ts";
import { TOOL_RESULT_INTERRUPTED } from "@/engine/queue/runtime/interruption-text.ts";
import { detectInplaceEditTargets } from "@/engine/tools/_infra/command-analysis/inplace-edit.ts";
import { parseSedEditInvocation } from "@/engine/tools/_infra/command-analysis/sed-edit.ts";
import { boundedStreamText } from "@/engine/tools/builtins/auto-bg.ts";
import {
  type BackgroundShell,
  disposeShellStreams,
  killBackground,
  newShellId,
  newShellStreams,
  pruneExitedShells,
  SHELLS,
} from "@/engine/tools/builtins/background.ts";
import {
  BACKGROUND_OUTPUT_LIMIT_NOTICE,
  createBackgroundOutputLimiter,
  MAX_BACKGROUND_OUTPUT_BYTES,
} from "@/engine/tools/builtins/background-output-limit.ts";
import {
  finalizeBashExecution,
  readTextFileOrNull,
  resolveCommandPath,
  stoppedShellOutput,
} from "@/engine/tools/builtins/bash-result.ts";
import { cleanupCwdFile, recoverCwdIfMissing } from "@/engine/tools/builtins/cwd.ts";
import {
  drainStream,
  makeTaskLogAppender,
  prepareExecCommand,
  spawnShell,
  terminateShell,
} from "@/engine/tools/builtins/exec.ts";
import {
  type ForegroundResult,
  leftoverProcessNotice,
} from "@/engine/tools/builtins/foreground.ts";
import { capHeadCombined } from "@/engine/tools/builtins/output.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { type ToolResult, toolResultText } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { snapshotBeforeFileMutation } from "@/kernel/storage/file-history.ts";

export const MAIN_BASH_WAIT_MS = 2_000;

export interface ParsedBashInput {
  command?: unknown;
  timeout?: unknown;
  run_in_background?: unknown;
}

export interface ParsedBashCall {
  callId: string;
  args: ParsedBashInput;
  command: string;
  displayCommand: string;
  destructiveWarning: string | null;
  dangerouslyDisableSandbox: boolean;
  isSidechain: boolean;
  projectDir: string;
}

export function runMainBackgroundBash(
  parsed: ParsedBashCall,
  ctx: RequestContext,
): Promise<ToolResult> {
  const {
    callId,
    command,
    displayCommand,
    destructiveWarning,
    dangerouslyDisableSandbox,
    projectDir,
  } = parsed;
  const slot = ctx.bashMessageBatch?.claim();
  const isQueued = slot !== undefined && !slot.isReadyNow;

  const shellId = newShellId();
  const initialStartedAt = Date.now();
  const shellAbort = new AbortController();
  let stopped = false;
  let detached = false;
  let callSettled = false;
  let activeCwdFilePath: string | null = null;
  let activeStartTimeMs = initialStartedAt;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;

  let resolveCallResult!: (result: ToolResult) => void;
  const callResultPromise = new Promise<ToolResult>((resolve) => {
    resolveCallResult = resolve;
  });

  const settleCall = (result: ToolResult): void => {
    if (callSettled) return;
    callSettled = true;
    resolveCallResult(result);
  };

  const clearWaitTimer = (): void => {
    if (waitTimer !== null) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  };

  const detachWithReceipt = (): void => {
    if (callSettled) return;
    detached = true;
    clearWaitTimer();
    slot?.markDetached();
    settleCall({
      tool_use_id: callId,
      content: buildBackgroundShellReceipt(shellId),
      meta: { kind: "bash", status: "background", shell_id: shellId, main_command: true },
    });
  };

  const shell: BackgroundShell = {
    id: shellId,
    command: displayCommand,
    startedAt: initialStartedAt,
    ...newShellStreams(shellId),
    status: "running",
    exitCode: null,
    child: null,
  };

  const handleStop = (options: CancelTaskTreeOptions): CancelTaskTreeOptions => {
    stopped = true;
    shellAbort.abort();
    cleanupCwdFile(activeCwdFilePath);
    activeCwdFilePath = null;
    detachWithReceipt();
    return { ...options, reason: stoppedShellOutput(shell, options.reason) };
  };
  shell.stop = handleStop;
  shell.terminate = () => {
    stopped = true;
    shellAbort.abort();
    if (shell.child) void terminateShell(shell.child);
  };

  SHELLS.set(shellId, shell);
  startShellTask({
    shellId,
    command,
    displayCommand,
    parentToolCallId: callId,
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    startedAt: initialStartedAt,
    mainCommand: true,
    ...(isQueued ? { queued: true } : {}),
    ...(slot ? { batchOrder: { batchId: slot.batchId, index: slot.index } } : {}),
  });

  const releaseController = backgroundControllers.register(callId, {
    taskId: shellId,
    signal: () => {
      detachWithReceipt();
    },
    isBackgrounded: () => detached,
    hasStarted: () => shell.child !== null,
    canMoveNow: () => !detached && shell.child !== null,
    abort: () => {
      cleanupCwdFile(activeCwdFilePath);
      activeCwdFilePath = null;
      killBackground(shellId);
    },
  });

  const onTurnAbort = (): void => {
    if (detached) return;
    if (shell.child !== null) {
      detachWithReceipt();
      return;
    }
    stopped = true;
    shellAbort.abort();
    SHELLS.delete(shellId);
    disposeShellStreams(shell);
    removeTask(shellId);
    settleCall({
      tool_use_id: callId,
      content: TOOL_RESULT_INTERRUPTED,
      is_error: true,
    });
  };

  if (ctx.abortSignal?.aborted) {
    onTurnAbort();
  } else {
    ctx.abortSignal?.addEventListener("abort", onTurnAbort, { once: true });
  }

  if (isQueued && !stopped) {
    if (slot.hasPriorDetached()) {
      detachWithReceipt();
    } else {
      void slot.whenPriorDetached.then(() => {
        if (!stopped && shell.child === null) detachWithReceipt();
      });
    }
  }

  void (async () => {
    try {
      if (slot !== undefined) {
        await slot.ready;
      }
      if (stopped || !SHELLS.has(shellId)) return;

      recoverCwdIfMissing();
      const executionCwd = getTrackedCwd();
      const inplaceTargets = detectInplaceEditTargets(command, executionCwd);
      for (const target of inplaceTargets) {
        await snapshotBeforeFileMutation(ctx, target);
      }
      if (stopped || !SHELLS.has(shellId)) return;

      const sedEdit = parseSedEditInvocation(command);
      const sedEditPath = sedEdit ? resolveCommandPath(sedEdit.filePath, executionCwd) : null;
      const sedEditBefore = sedEditPath !== null ? readTextFileOrNull(sedEditPath) : null;

      const prepared = await prepareExecCommand({
        command,
        dangerouslyDisableSandbox,
        trackCwd: true,
        projectDir,
      });
      activeCwdFilePath = prepared.cwdFilePath;
      if (stopped || !SHELLS.has(shellId)) {
        cleanupCwdFile(activeCwdFilePath);
        activeCwdFilePath = null;
        return;
      }

      activeStartTimeMs = Date.now();
      shell.startedAt = activeStartTimeMs;
      setShellTaskStarted(shellId, activeStartTimeMs);

      const child = spawnShell(prepared.execCommand, {
        cwd: executionCwd,
        login: prepared.login,
        ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
        command,
      });
      shell.child = child;

      if (!detached) {
        if (ctx.abortSignal?.aborted) {
          detachWithReceipt();
        } else {
          waitTimer = setTimeout(() => {
            waitTimer = null;
            detachWithReceipt();
          }, MAIN_BASH_WAIT_MS);
        }
      }

      shell.stopWatchdog = watchForInteractiveWait({
        taskId: shellId,
        toolUseId: callId,
      });
      shell.stopPressureReap = startPressureReap({
        taskId: shellId,
        ownerId: undefined,
        kill: () => {
          killBackground(shellId);
        },
      });

      const log = makeTaskLogAppender(resolveTaskLogPath(shellId));
      let outputOpen = true;
      let outputClosed = false;
      let terminationRequested = false;
      const stopOutput = (): void => {
        outputOpen = false;
        if (outputClosed) return;
        outputClosed = true;
        log.close();
      };
      const terminateChild = (): void => {
        if (terminationRequested) return;
        terminationRequested = true;
        void terminateShell(child);
      };
      shell.stopOutput = stopOutput;
      shell.terminate = () => {
        stopped = true;
        shellAbort.abort();
        terminateChild();
      };

      const acceptChunk = createBackgroundOutputLimiter({
        maxBytes: MAX_BACKGROUND_OUTPUT_BYTES,
        onExceeded: () => {
          if (!outputOpen) return;
          shell.stderr.buffer.append(BACKGROUND_OUTPUT_LIMIT_NOTICE);
          log.queueChunk(`\n${BACKGROUND_OUTPUT_LIMIT_NOTICE}\n`);
          terminateChild();
        },
      });

      const stdoutDrain = drainStream(child.stdout, {
        buffer: shell.stdout.buffer,
        onChunk: (chunk) => {
          log.queueChunk(chunk);
          appendShellOutput(shellId, chunk);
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

      const code = await child.exited;
      clearWaitTimer();
      ctx.abortSignal?.removeEventListener("abort", onTurnAbort);
      shell.stopWatchdog?.();
      delete shell.stopWatchdog;
      shell.stopPressureReap?.();
      delete shell.stopPressureReap;
      await Promise.allSettled([stdoutDrain, stderrDrain]);
      stopOutput();

      if (stopped || !SHELLS.has(shellId)) {
        cleanupCwdFile(activeCwdFilePath);
        activeCwdFilePath = null;
        return;
      }

      const answeredDirectly = !detached;
      // From here the call answers with the output, so a move request can no longer turn it into a receipt.
      if (answeredDirectly) releaseController();
      const numericExit = typeof code === "number" ? code : -1;
      shell.status = "exited";
      shell.exitCode = numericExit;
      const stdoutText = boundedStreamText(shell.stdout.buffer);
      const stderrText = boundedStreamText(shell.stderr.buffer);
      const capped = capHeadCombined(stdoutText, stderrText);
      const out: ForegroundResult = {
        exitCode: numericExit,
        stdout: capped.stdout,
        stderr: capped.stderr,
        stdoutRaw: stdoutText,
        stderrRaw: stderrText,
        stdoutTruncated: capped.stdoutTruncated,
        stderrTruncated: capped.stderrTruncated,
        timedOut: false,
        elapsedMs: Math.max(0, Date.now() - activeStartTimeMs),
        processNotice: terminationRequested ? undefined : await leftoverProcessNotice(child.pid),
      };

      if (answeredDirectly) {
        SHELLS.delete(shellId);
        disposeShellStreams(shell);
        removeTask(shellId);
      }

      activeCwdFilePath = null;
      const finalized = await finalizeBashExecution({
        callId,
        command,
        ctx,
        isSidechain: false,
        projectDir,
        executionCwd,
        cwdFilePath: prepared.cwdFilePath,
        sandboxed: prepared.sandboxed,
        sandboxLogTag: prepared.logTag,
        commandStartTimeMs: activeStartTimeMs,
        inplaceTargets,
        sedEditPath,
        sedEditBefore,
        destructiveWarning,
        out,
        executionSignal: shellAbort.signal,
        delivery: answeredDirectly ? "call" : "notification",
      });

      if (answeredDirectly) {
        settleCall(finalized);
        return;
      }

      completeTask(shellId, {
        content: toolResultText(finalized.content),
        isError: finalized.is_error === true,
        exitCode: numericExit,
      });
      pruneExitedShells();
    } catch (err) {
      clearWaitTimer();
      cleanupCwdFile(activeCwdFilePath);
      activeCwdFilePath = null;
      if (!stopped && SHELLS.has(shellId)) {
        const message = err instanceof Error ? err.message : String(err);
        if (!detached) {
          SHELLS.delete(shellId);
          disposeShellStreams(shell);
          removeTask(shellId);
          settleCall({
            tool_use_id: callId,
            content: message,
            is_error: true,
          });
          return;
        }
        shell.status = "exited";
        shell.exitCode = -1;
        completeTask(shellId, {
          content: message,
          isError: true,
          exitCode: -1,
        });
        pruneExitedShells();
      }
    } finally {
      clearWaitTimer();
      ctx.abortSignal?.removeEventListener("abort", onTurnAbort);
      releaseController();
      slot?.done();
    }
  })();

  return callResultPromise;
}
