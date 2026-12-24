import { resolveTaskLogPath } from "@/engine/background/tasks/output-files.ts";
import {
  SHELLS,
  spawnBackground,
  stopBackgroundShell,
} from "@/engine/tools/builtins/background.ts";
import { prepareExecCommand } from "@/engine/tools/builtins/exec.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { MonitorSchema, maxMonitorTimeoutMs } from "@/engine/tools/dynamic/Monitor.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { formatDurationCompact } from "@/kernel/std/text/format.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type InputIssue, parseMonitorInput } from "./input.ts";
import { startSocketMonitor } from "./socket.ts";
import { startMonitorWatch } from "./watch.ts";

const ISSUE_JSON_INDENT = 2;
const STARTED = /^Monitor started \(task (\S+), expires in (\S+) /;

function invalidInput(callId: string, issues: InputIssue[]): ToolResult {
  return {
    tool_use_id: callId,
    content: `<tool_use_error>InputValidationError: ${JSON.stringify(issues, null, ISSUE_JSON_INDENT)}</tool_use_error>`,
    is_error: true,
  };
}

/** What the call answers once the watch runs. */
function startedReceipt(taskId: string, timeoutMs: number): string {
  return `Monitor started (task ${taskId}, expires in ${formatDurationCompact(timeoutMs)} unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`;
}

// The screen shows the receipt as the task and how long the watch may run.
function startedRow(content: string): string {
  const started = STARTED.exec(content);
  return started === null
    ? content
    : `Monitor started · task ${started[1]} · timeout ${started[2]}`;
}

function descriptionOf(input: unknown): string {
  return isRecord(input) && typeof input.description === "string" ? input.description : "";
}

interface CommandWatch {
  callId: string;
  command: string;
  description: string;
  timeoutMs: number;
  ctx: RequestContext;
}

async function startCommandMonitor(
  input: CommandWatch,
): Promise<{ id: string } | { error: string }> {
  const { ctx, command, description, timeoutMs } = input;
  const isSidechain = !!ctx.subagentLabel;
  const prepared = await prepareExecCommand({
    command: command,
    dangerouslyDisableSandbox: false,
    trackCwd: false,
    projectDir: ctx.originalCwd ?? ctx.cwd,
    stderr: "apart",
  });
  return spawnBackground({
    execCommand: prepared.execCommand,
    command: command,
    displayCommand: description,
    parentToolCallId: input.callId,
    isSidechain,
    cwd: isSidechain ? ctx.cwd : getTrackedCwd(),
    login: prepared.login,
    ...(ctx.agentOwnerId !== undefined ? { ownerId: ctx.agentOwnerId } : {}),
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    watch: (shellId) =>
      startMonitorWatch({
        taskId: shellId,
        description,
        timeoutMs,
        ownerId: ctx.agentOwnerId,
        sessionId: ctx.sessionId,
        stopSource: () =>
          "ok" in
          stopBackgroundShell(shellId, {
            reason: "Monitor stopped",
            suppressRootNotification: true,
          }),
        stderrFile: () =>
          (SHELLS.get(shellId)?.stderr.buffer.length ?? 0) > 0
            ? resolveTaskLogPath(shellId)
            : undefined,
      }),
  });
}

/**
 * Watches a command's stdout, or a WebSocket's text frames, in the background:
 * each line reaches the caller as an event while it keeps working, until the
 * source ends, the watch expires or it is stopped.
 */
export const Monitor: ToolHandler = {
  schema: MonitorSchema,
  isConcurrencySafe: true,
  render: {
    userFacingLabel: () => "Monitor",
    summarizeArgs: descriptionOf,
    formatResult: startedRow,
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const request = parseMonitorInput(call.input);
    if ("issues" in request) return invalidInput(call.id, request.issues);
    const timeoutMs = Math.min(request.timeoutMs, maxMonitorTimeoutMs());
    const started =
      request.source.kind === "command"
        ? await startCommandMonitor({
            callId: call.id,
            command: request.source.command,
            description: request.description,
            timeoutMs,
            ctx,
          })
        : await startSocketMonitor({
            description: request.description,
            timeoutMs,
            url: request.source.url,
            protocols: request.source.protocols,
            parentToolCallId: call.id,
            isSidechain: !!ctx.subagentLabel,
            ownerId: ctx.agentOwnerId,
            sessionId: ctx.sessionId,
          });
    if ("error" in started) return { tool_use_id: call.id, content: started.error, is_error: true };
    return { tool_use_id: call.id, content: startedReceipt(started.id, timeoutMs) };
  },
};
