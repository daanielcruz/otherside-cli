import { pastProgressThreshold } from "@/engine/background/tasks/background-controllers.ts";
import type { OutputProgress } from "@/engine/tools/_infra/spill-buffer.ts";
import {
  BASH_PROGRESS_INTERVAL_MS,
  BASH_PROGRESS_TAIL_LINES,
  drainStreamToString,
  formatElapsed,
  fullTextProgress,
  spawnShell,
  terminateShell,
} from "@/engine/tools/builtins/exec.ts";
import { capHeadCombined } from "@/engine/tools/builtins/output.ts";
import { formatFileSize } from "@/kernel/mcp/client/output/describe.ts";
import { type GroupOwnership, processGroupAlive } from "@/kernel/std/proc/process-groups/index.ts";
import { formatDuration } from "@/kernel/std/text/format.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface ForegroundResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  stdoutRaw: string;
  stderrRaw: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  elapsedMs: number;
  processNotice?: string | undefined;
}

export async function leftoverProcessNotice(pgid: number): Promise<string | undefined> {
  if (!(await processGroupAlive(pgid))) return undefined;
  return `A background process from this command is still running (pgid ${pgid}); it stops when this agent ends.`;
}

export function formatBashLiveProgress(
  progress: OutputProgress,
  elapsedMs: number,
  timeoutSuffix = "",
): string | null {
  const time = `(${formatElapsed(elapsedMs)}${timeoutSuffix})`;
  const trimmedTail = progress.tailText.replace(/\n+$/, "");
  if (progress.spilledChars === 0 && trimmedTail === "") return null;
  const tailLines = trimmedTail.split("\n");
  const shown = tailLines.slice(-BASH_PROGRESS_TAIL_LINES);
  const lineCount = progress.spilledNewlines + tailLines.length;
  const status =
    progress.spilledChars > 0
      ? `~${lineCount} lines ${time} ${formatFileSize(progress.spilledChars + Buffer.byteLength(progress.tailText))}`
      : `${hiddenLinesLabel(lineCount - shown.length)}${time}`;
  return `${shown.join("\n")}\n${status}`;
}

/**
 * A running command's progress once it has run past the progress threshold: the
 * tail of what it printed over its elapsed time, which names its timeout only
 * when the call set one.
 */
export function makeBashProgressSink(
  sink: RequestContext["progressSink"],
  requestedTimeoutMs: number | undefined,
): ((progress: OutputProgress) => void) | undefined {
  if (!sink) return undefined;
  const startedAt = Date.now();
  let lastEmit = 0;
  const timeoutSuffix =
    requestedTimeoutMs === undefined
      ? ""
      : ` · timeout ${formatDuration(requestedTimeoutMs).replace(/ 0s$/, "")}`;
  return (progress) => {
    if (!pastProgressThreshold(startedAt)) return;
    const now = Date.now();
    if (now - lastEmit < BASH_PROGRESS_INTERVAL_MS) return;
    lastEmit = now;
    const elapsedMs = now - startedAt;
    const formatted = formatBashLiveProgress(progress, elapsedMs, timeoutSuffix);
    if (formatted === null) {
      sink({ kind: "text", text: `Running… (${formatElapsed(elapsedMs)}${timeoutSuffix})` });
      return;
    }
    sink({ kind: "text", text: formatted });
  };
}

function hiddenLinesLabel(hidden: number): string {
  return hidden > 0 ? `+${hidden} lines ` : "";
}

export async function runForeground(
  command: string,
  timeoutMs: number,
  cwd: string,
  signal?: AbortSignal,
  onStdout?: (progress: OutputProgress) => void,
  login?: boolean | undefined,
  ownership: GroupOwnership = {},
): Promise<ForegroundResult> {
  const start = Date.now();
  const child = spawnShell(command, { ...ownership, cwd, login });

  let timedOut = false;
  let aborted = false;
  let termination: Promise<void> | undefined;
  const terminate = (): void => {
    termination ??= terminateShell(child);
  };
  const abort = (): void => {
    aborted = true;
    terminate();
  };
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTicker: ReturnType<typeof setInterval> | null = null;
  let abortListenerAttached = false;
  let stdoutText = "";
  let stderrText = "";
  let exit: number | null | undefined;
  try {
    if (signal) {
      signal.addEventListener("abort", abort, { once: true });
      abortListenerAttached = true;
      if (signal.aborted && !aborted) abort();
    }
    killTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);

    const exited: Promise<number | null> = child.exited.then((c) =>
      typeof c === "number" ? c : null,
    );
    let latestProgress: OutputProgress = { tailText: "", spilledChars: 0, spilledNewlines: 0 };
    const onStdoutTracked = onStdout
      ? (acc: string) => {
          latestProgress = fullTextProgress(acc);
          onStdout(latestProgress);
        }
      : undefined;
    progressTicker = onStdout
      ? setInterval(() => onStdout(latestProgress), BASH_PROGRESS_INTERVAL_MS)
      : null;
    [stdoutText, stderrText, exit] = await Promise.all([
      drainStreamToString(child.stdout, exited, onStdoutTracked),
      drainStreamToString(child.stderr, exited),
      child.exited,
    ]);
  } catch (error) {
    if (child.exitCode === null) terminate();
    throw error;
  } finally {
    if (progressTicker) clearInterval(progressTicker);
    if (killTimer) clearTimeout(killTimer);
    await termination;
    if (abortListenerAttached) signal?.removeEventListener("abort", abort);
  }

  if (timedOut || aborted) {
    const notice = aborted
      ? "Interrupted by user"
      : `Command timed out after ${formatDuration(timeoutMs)}`;
    const mergedStderr = stderrText.length > 0 ? `${notice} ${stderrText}` : notice;
    const capped = capHeadCombined(stdoutText, mergedStderr);
    return {
      exitCode: typeof exit === "number" ? exit : -1,
      stdout: capped.stdout,
      stderr: capped.stderr,
      stdoutRaw: stdoutText,
      stderrRaw: mergedStderr,
      stdoutTruncated: capped.stdoutTruncated,
      stderrTruncated: capped.stderrTruncated,
      timedOut: true,
      elapsedMs: Date.now() - start,
    };
  }

  const capped = capHeadCombined(stdoutText, stderrText);
  return {
    exitCode: typeof exit === "number" ? exit : -1,
    stdout: capped.stdout,
    stderr: capped.stderr,
    stdoutRaw: stdoutText,
    stderrRaw: stderrText,
    stdoutTruncated: capped.stdoutTruncated,
    stderrTruncated: capped.stderrTruncated,
    timedOut: false,
    elapsedMs: Date.now() - start,
    processNotice: await leftoverProcessNotice(child.pid),
  };
}
