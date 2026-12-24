import { buildUserBackgroundedShellReceipt } from "@/engine/background/tasks/notification.ts";
import { resolveTaskLogPath } from "@/engine/background/tasks/output-files.ts";
import { shellDeadlineNotice } from "@/engine/background/tasks/shell-deadline.ts";
import { bashCommentLabel } from "@/engine/tools/_infra/command-analysis/commands.ts";
import {
  detectDestructiveCommand,
  isDestructiveWarnEnabled,
} from "@/engine/tools/_infra/command-analysis/destructive.ts";
import { detectInplaceEditTargets } from "@/engine/tools/_infra/command-analysis/inplace-edit.ts";
import { isReadOnlyBashCommand } from "@/engine/tools/_infra/command-analysis/read-only.ts";
import {
  parseSedEditInvocation,
  type SedEditInfo,
} from "@/engine/tools/_infra/command-analysis/sed-edit.ts";
import {
  backgroundTimeoutMs,
  foregroundTimeoutMs,
} from "@/engine/tools/_infra/command-analysis/timeouts.ts";
import { type AutoBgOutcome, runForegroundWithAutoBg } from "@/engine/tools/builtins/auto-bg.ts";
import {
  backgroundShellsDisabled,
  runsMainBashInBackground,
  spawnBackground,
} from "@/engine/tools/builtins/background.ts";
import {
  type ParsedBashCall,
  type ParsedBashInput,
  runMainBackgroundBash,
} from "@/engine/tools/builtins/bash-main-background.ts";
import {
  finalizeBashExecution,
  readTextFileOrNull,
  resolveCommandPath,
} from "@/engine/tools/builtins/bash-result.ts";
import { cleanupCwdFile, recoverCwdIfMissing } from "@/engine/tools/builtins/cwd.ts";
import { prepareExecCommand } from "@/engine/tools/builtins/exec.ts";
import { makeBashProgressSink } from "@/engine/tools/builtins/foreground.ts";
import { filePathSegment, type ToolArgSegment, type ToolHandler } from "@/engine/tools/contract.ts";
import { BashSchema } from "@/engine/tools/dynamic/Bash.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { BackgroundMoveCause } from "@/kernel/std/types/events.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { snapshotBeforeFileMutation } from "@/kernel/storage/file-history.ts";

export {
  type AutoBgEligibleSpawn,
  type AutoBgOutcome,
  runForegroundWithAutoBg,
} from "@/engine/tools/builtins/auto-bg.ts";
export {
  type BashSummary,
  killBackground,
  killShellsForOwner,
  listBackground,
  pollBackground,
} from "@/engine/tools/builtins/background.ts";
export { MAIN_BASH_WAIT_MS } from "@/engine/tools/builtins/bash-main-background.ts";
export {
  appendShellResetMessage,
  recoverCwdIfMissing,
  resolveTrackedCwd,
} from "@/engine/tools/builtins/cwd.ts";
export type { CombinedCap } from "@/engine/tools/builtins/output.ts";
export {
  appendExitCodeNote,
  capHeadCombined,
  mergeStdoutStderr,
  OUTPUT_CAP,
} from "@/engine/tools/builtins/output.ts";
export { countNonEmptyLines, isReadOrSearchCommand } from "@/engine/tools/builtins/safety.ts";

const BACKGROUND_OUTPUT_GUIDANCE =
  "Do not poll the log. Use Read only if you need the output or the user asks for a progress update.";

// What the model reads when a running foreground command moves to the background.
// A command the user moved gets no timeout account and no reading hint.
interface BackgroundHandoff {
  outcome: AutoBgOutcome;
  timeoutMs: number;
  /** What moved the command when its timeout did not; the user's key unless told otherwise. */
  moveCause: BackgroundMoveCause | undefined;
}

function backgroundHandoffText(handoff: BackgroundHandoff): string {
  return handoffSentences(handoff)
    .filter((sentence) => sentence !== undefined)
    .join(" ");
}

function handoffSentences({
  outcome,
  timeoutMs,
  moveCause,
}: BackgroundHandoff): Array<string | undefined> {
  const deadline =
    outcome.deadlineMs !== undefined ? shellDeadlineNotice(outcome.deadlineMs) : undefined;
  if (outcome.cause === "timeout") {
    return [
      timeoutMoveSentence(outcome.shellId, timeoutMs),
      ...timeoutHandoffSentences(outcome, deadline),
    ];
  }
  if (moveCause === "queued_input") return queuedInputHandoffSentences(outcome.shellId, deadline);
  return [buildUserBackgroundedShellReceipt(outcome.shellId), deadline];
}

const STILL_RUNNING_GUIDANCE = "It is running now: do not start a second copy while it runs.";
const INTERIM_OUTPUT_GUIDANCE = "To check interim output, use Read on that file path.";
const NO_OUTPUT_YET_GUIDANCE =
  "No output had been read from it when it was moved. A program that buffers its output, or a pipe into one such as tail, can keep the output file empty until the command finishes.";

function timeoutMoveSentence(shellId: string, timeoutMs: number): string {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return `Command did not complete within its ${seconds}s timeout and was moved to the background (ID: ${shellId}).`;
}

function timeoutHandoffSentences(
  outcome: AutoBgOutcome,
  deadline: string | undefined,
): Array<string | undefined> {
  return [
    `Output is being written to: ${resolveTaskLogPath(outcome.shellId)}.`,
    "You will be notified when it completes.",
    deadline,
    STILL_RUNNING_GUIDANCE,
    outcome.hadOutput ? undefined : NO_OUTPUT_YET_GUIDANCE,
    INTERIM_OUTPUT_GUIDANCE,
  ];
}

function queuedInputHandoffSentences(
  shellId: string,
  deadline: string | undefined,
): Array<string | undefined> {
  return [
    `Command was moved to the background (ID: ${shellId}) so that a message that arrived while it was running can reach you; it was not interrupted. Output is being written to: ${resolveTaskLogPath(shellId)}.`,
    "You will be notified when it completes.",
    "Until then it has not finished, whatever its output shows, so do not start a step that needs its result.",
    deadline,
    STILL_RUNNING_GUIDANCE,
    INTERIM_OUTPUT_GUIDANCE,
  ];
}

function commandFromInput(input: unknown): string {
  if (!isRecord(input)) return "";
  return typeof input.command === "string" ? input.command : "";
}

function descriptionFromInput(input: unknown): string {
  if (!isRecord(input)) return "";
  return typeof input.description === "string" ? input.description : "";
}

function semanticNumber(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!/^[-+]?\d+(\.\d+)?$/.test(trimmed)) return value;
  const number = Number(trimmed);
  return Number.isFinite(number) ? number : value;
}

function semanticBoolean(value: unknown): unknown {
  if (value === "true") return true;
  if (value === "false") return false;
  return value;
}

function coerceBashInput(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const coerced = { ...input };
  if ("timeout" in coerced) coerced.timeout = semanticNumber(coerced.timeout);
  if ("run_in_background" in coerced) {
    coerced.run_in_background = semanticBoolean(coerced.run_in_background);
  }
  if ("dangerouslyDisableSandbox" in coerced) {
    coerced.dangerouslyDisableSandbox = semanticBoolean(coerced.dangerouslyDisableSandbox);
  }
  return coerced;
}

function sedEditFromInput(input: unknown): SedEditInfo | null {
  const command = commandFromInput(input);
  if (command.length === 0) return null;
  return parseSedEditInvocation(command);
}

function bashCommandText(input: unknown): string {
  const command = commandFromInput(input);
  return command.length > 0 ? command : descriptionFromInput(input);
}

function bashCommandSegments(input: unknown): ToolArgSegment[] {
  const text = bashCommandText(input);
  return text.length > 0 ? [{ kind: "text", text }] : [];
}

function parseBashCall(
  call: ToolCall,
  ctx: RequestContext,
): ParsedBashCall | { errorResult: ToolResult } {
  const args = (call.input ?? {}) as ParsedBashInput;
  const command = typeof args.command === "string" ? args.command : null;
  if (!command) {
    const obj = (call.input ?? {}) as Record<string, unknown>;
    const keys = Object.keys(obj);
    const desc = typeof obj.description === "string" ? (obj.description as string) : null;
    let hint = "";
    if (desc !== null && keys.length > 0 && !keys.includes("command")) {
      hint = ` You passed \`description\` but no \`command\`. Retry with: {"command": "<shell command to run>", "description": "${desc}"}`;
    } else if (keys.length > 0) {
      hint = ` Received keys: [${keys.join(", ")}]. Retry with the shell command in the \`command\` field.`;
    }
    return {
      errorResult: {
        tool_use_id: call.id,
        content: `\`command\` is required (the shell command to execute).${hint}`,
        is_error: true,
      },
    };
  }

  const inputDescription =
    typeof (args as { description?: unknown }).description === "string"
      ? (args as { description: string }).description.trim() || null
      : null;
  const commentLabel = bashCommentLabel(command);
  const displayCommand = inputDescription ?? commentLabel ?? command;

  const destructiveWarning = isDestructiveWarnEnabled()
    ? (detectDestructiveCommand(command)?.warning ?? null)
    : null;

  const dangerouslyDisableSandbox =
    typeof (args as { dangerouslyDisableSandbox?: unknown }).dangerouslyDisableSandbox === "boolean"
      ? Boolean((args as { dangerouslyDisableSandbox: boolean }).dangerouslyDisableSandbox)
      : false;

  const isSidechain = !!ctx.subagentLabel;
  // The project the session was opened in, before any worktree; never the process directory,
  // which one agent process shares across sessions in different folders.
  const projectDir = ctx.originalCwd ?? ctx.cwd;

  return {
    callId: call.id,
    args,
    command,
    displayCommand,
    destructiveWarning,
    dangerouslyDisableSandbox,
    isSidechain,
    projectDir,
  };
}

async function executeForegroundBash(
  parsed: ParsedBashCall,
  ctx: RequestContext,
): Promise<ToolResult> {
  const {
    callId,
    args,
    command,
    displayCommand,
    destructiveWarning,
    dangerouslyDisableSandbox,
    isSidechain,
    projectDir,
  } = parsed;
  const backgroundDisabled = backgroundShellsDisabled();
  const runInBackground = args.run_in_background === true && !backgroundDisabled;

  if (!isSidechain) recoverCwdIfMissing();
  const executionCwd = isSidechain ? ctx.cwd : getTrackedCwd();
  const inplaceTargets = detectInplaceEditTargets(command, executionCwd);
  for (const target of inplaceTargets) {
    await snapshotBeforeFileMutation(ctx, target);
  }

  const sedEdit = parseSedEditInvocation(command);
  const sedEditPath = sedEdit ? resolveCommandPath(sedEdit.filePath, executionCwd) : null;
  const sedEditBefore = sedEditPath !== null ? readTextFileOrNull(sedEditPath) : null;

  const {
    execCommand: wrappedCommand,
    sandboxed,
    logTag: sandboxLogTag,
    login,
    cwdFilePath,
  } = await prepareExecCommand({
    command,
    dangerouslyDisableSandbox,
    trackCwd: !runInBackground,
    projectDir,
  });

  let requestedTimeoutMs: number | null = null;
  if (args.timeout !== undefined && args.timeout !== null) {
    const n = typeof args.timeout === "number" ? args.timeout : Number(args.timeout);
    if (!Number.isFinite(n)) {
      cleanupCwdFile(cwdFilePath);
      return {
        tool_use_id: callId,
        content: "`timeout` must be a number",
        is_error: true,
      };
    }
    const floored = Math.floor(n);
    if (floored > 0) requestedTimeoutMs = floored;
  }

  if (runInBackground) {
    const deadlineMs = backgroundTimeoutMs(requestedTimeoutMs);
    const r = spawnBackground({
      execCommand: wrappedCommand,
      command,
      displayCommand,
      parentToolCallId: callId,
      isSidechain,
      cwd: executionCwd,
      login,
      ...(deadlineMs !== undefined ? { timeoutMs: deadlineMs } : {}),
      ...(ctx.agentOwnerId !== undefined ? { ownerId: ctx.agentOwnerId } : {}),
      ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    });
    if ("error" in r) {
      return { tool_use_id: callId, content: r.error, is_error: true };
    }
    return {
      tool_use_id: callId,
      content: `Command running in background with ID: ${r.id}. Output is being written to: ${resolveTaskLogPath(r.id)}. You will be notified when it completes. ${BACKGROUND_OUTPUT_GUIDANCE}`,
      meta: { kind: "bash", status: "background", shell_id: r.id },
    };
  }

  const movesOnTimeout = !backgroundDisabled;
  const timeoutMs = foregroundTimeoutMs(requestedTimeoutMs);
  const commandStartTimeMs = Date.now();
  const onStdout = makeBashProgressSink(
    ctx.progressSink,
    requestedTimeoutMs === null ? undefined : timeoutMs,
  );
  const autoBgOutcome = await runForegroundWithAutoBg({
    command: wrappedCommand,
    displayCommand,
    parentToolCallId: callId,
    timeoutMs,
    movesOnTimeout,
    signal: ctx.abortSignal,
    ...(backgroundDisabled ? {} : { userBgSignaled: ctx.backgroundController?.signaled }),
    isSidechain,
    ...(ctx.agentOwnerId !== undefined ? { ownerId: ctx.agentOwnerId } : {}),
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(onStdout ? { onStdout } : {}),
    originalCommand: command,
    cwd: executionCwd,
    cwdFilePath,
    login,
  });
  if (autoBgOutcome.promoted) {
    return {
      tool_use_id: callId,
      content: backgroundHandoffText({
        outcome: autoBgOutcome,
        timeoutMs,
        moveCause: ctx.backgroundController?.moveCause?.(),
      }),
      meta: { kind: "bash", status: "background", shell_id: autoBgOutcome.shellId },
    };
  }

  return finalizeBashExecution({
    callId,
    command,
    ctx,
    isSidechain,
    projectDir,
    executionCwd,
    cwdFilePath,
    sandboxed,
    sandboxLogTag,
    commandStartTimeMs,
    inplaceTargets,
    sedEditPath,
    sedEditBefore,
    destructiveWarning,
    out: autoBgOutcome.result,
    executionSignal: ctx.abortSignal,
    delivery: "call",
  });
}

export async function runForegroundBash(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
  const parsed = parseBashCall(call, ctx);
  if ("errorResult" in parsed) return parsed.errorResult;
  return executeForegroundBash(parsed, ctx);
}

export const Bash: ToolHandler = {
  schema: BashSchema,
  coerceInput: coerceBashInput,
  // A read-only command changes nothing another call could see, so several run together.
  isConcurrencySafe: (input) => isReadOnlyBashCommand(commandFromInput(coerceBashInput(input))),
  render: {
    userFacingLabel(input) {
      return sedEditFromInput(input) !== null ? "Update" : "Bash";
    },
    summarizeArgs(input) {
      const sedInfo = sedEditFromInput(input);
      if (sedInfo !== null) return sedInfo.filePath;
      return bashCommandText(input);
    },
    summarizeArgSegments(input) {
      const sedInfo = sedEditFromInput(input);
      if (sedInfo !== null) return [filePathSegment(sedInfo.filePath)];
      return bashCommandSegments(input);
    },
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const parsed = parseBashCall(call, ctx);
    if ("errorResult" in parsed) return parsed.errorResult;
    const isMainAgent =
      !parsed.isSidechain && ctx.agentOwnerId === undefined && ctx.isForkChild !== true;
    if (runsMainBashInBackground(isMainAgent)) {
      return runMainBackgroundBash(parsed, ctx);
    }
    return executeForegroundBash(parsed, ctx);
  },
};
