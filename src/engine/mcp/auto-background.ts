import {
  type BackgroundTask,
  cancelTaskTree,
  completeTask,
  listRunning,
  startMcpTask,
  taskRunRef,
} from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import { hasPendingElicitation } from "@/engine/mcp/elicitation.ts";
import { backgroundShellsDisabled } from "@/engine/tools/builtins/background.ts";
import { mcpAutoBackgroundOverrideMs } from "@/kernel/config/mcp-tool-timeouts.ts";
import {
  installMcpCallRunner,
  type McpCallOutcome,
  type McpCallRunner,
  type McpToolCall,
  toolResultOfOutcome,
} from "@/kernel/mcp/client/call-runner.ts";
import { persistImageBlocks } from "@/kernel/mcp/client/output/persist.ts";
import { isEnvTruthy } from "@/kernel/std/proc/env.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { ToolProgressSink } from "@/kernel/std/types/events.ts";
import { type ToolResult, toolResultText } from "@/kernel/std/types/message.ts";

const DEFAULT_AUTO_BACKGROUND_MS = 120_000;
// The longest delay a timer can hold.
const MAX_AUTO_BACKGROUND_MS = 2_147_483_647;
// Calls to an editor's own server answer the editor, never a background task.
const FOREGROUND_ONLY_TRANSPORTS: ReadonlySet<string> = new Set(["sse-ide", "ws-ide"]);

type Handoff = "settled" | "timer" | "message" | "user";
type Move = Extract<Handoff, "message" | "user">;

function runsWithoutTerminal(): boolean {
  const kind = getRuntimeKind();
  return kind === "print" || kind === "piped";
}

/**
 * How long a call to a server over `transportType` stays in the foreground
 * before it moves to the background; zero keeps it in the foreground.
 */
export function mcpAutoBackgroundMs(transportType: string | undefined): number {
  if (FOREGROUND_ONLY_TRANSPORTS.has(transportType ?? "")) return 0;
  if (backgroundShellsDisabled()) return 0;
  if (runsWithoutTerminal() && !isEnvTruthy(process.env.CLAUDE_AUTO_BACKGROUND_TASKS)) return 0;
  const override = mcpAutoBackgroundOverrideMs();
  if (override === null) return DEFAULT_AUTO_BACKGROUND_MS;
  return Math.min(Math.max(0, override), MAX_AUTO_BACKGROUND_MS);
}

// Foreground calls that sending queued messages now may move to the background,
// each with the agent that made it (undefined: the main conversation). Each
// mover answers whether it moved.
const foregroundCalls = new Map<(move: Move) => boolean, string | undefined>();

/**
 * Queued messages are being sent now while an agent's turn runs: that agent's
 * foreground MCP calls that can move go to the background so the messages reach
 * it at once. Without an owner it is the main conversation's calls that move.
 */
export function moveForegroundMcpCallsToBackground(ownerId?: string): boolean {
  let moved = false;
  for (const [moveNow, callOwner] of [...foregroundCalls]) {
    if (callOwner === ownerId) moved = moveNow("message") || moved;
  }
  return moved;
}

/**
 * Waits for the call to settle, its timer to run out, or a message or the user
 * to move it. While it waits, the user's background key reaches it the way it
 * reaches every other running call: through its background controller.
 */
function awaitHandoff(
  call: McpToolCall,
  running: Promise<McpCallOutcome>,
  delayMs: number,
  elicitationPending: () => boolean,
): Promise<Handoff> {
  return new Promise<Handoff>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const canMoveNow = (): boolean =>
      !done && call.signal?.aborted !== true && !elicitationPending();
    const moveNow = (move: Move): boolean => {
      if (!canMoveNow()) return false;
      finish(move);
      return true;
    };
    const releaseController = backgroundControllers.register(call.toolUseId, {
      signal: () => {
        moveNow("user");
      },
      isBackgrounded: () => false,
      canMoveNow,
      ...(call.ownerId !== undefined ? { ownerId: call.ownerId } : {}),
    });
    const finish = (handoff: Handoff): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      foregroundCalls.delete(moveNow);
      releaseController();
      resolve(handoff);
    };
    // While the server waits on the user's answer the call stays where the
    // question is shown; the timer starts over.
    const arm = (): void => {
      timer = setTimeout(() => (elicitationPending() ? arm() : finish("timer")), delayMs);
    };
    foregroundCalls.set(moveNow, call.ownerId);
    arm();
    void running.then(() => finish("settled"));
  });
}

function handoffLead(task: BackgroundTask, handoff: Handoff, elapsedMs: number): string {
  if (handoff === "user") {
    return `MCP tool "${task.description}" was manually backgrounded by user as task ${task.id}; it was not interrupted and keeps running`;
  }
  if (handoff === "message") {
    return `MCP tool "${task.description}" was moved to the background as task ${task.id} so that a message that arrived while it was running can reach you; it was not interrupted and keeps running`;
  }
  return `MCP tool "${task.description}" is still running after ${Math.max(1, Math.round(elapsedMs / 1000))}s. It was moved to the background as task ${task.id} and keeps running`;
}

function handoffText(task: BackgroundTask, handoff: Handoff, elapsedMs: number): string {
  return `${handoffLead(task, handoff, elapsedMs)}; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "${task.id}". Note: it does not survive exiting this session.`;
}

function settleBackgroundCall(call: McpToolCall, taskId: string, outcome: McpCallOutcome): void {
  if (outcome.kind === "returned") {
    // A notification is text: images are saved and referenced by their file.
    const content = toolResultText(
      persistImageBlocks(outcome.result.content, {
        cwd: call.cwd,
        sessionId: call.sessionId,
        serverName: call.serverName,
        toolName: call.toolName,
        toolUseId: call.toolUseId,
      }),
    );
    if (outcome.result.is_error === true) {
      completeTask(taskId, { content, isError: true, mcpFailure: "tool_error" });
    } else {
      completeTask(taskId, { content, isError: false });
    }
    return;
  }
  if (outcome.aborted) {
    completeTask(taskId, { content: outcome.message, isError: false, killed: true });
    return;
  }
  completeTask(taskId, { content: outcome.message, isError: true, mcpFailure: "call_failed" });
}

/**
 * Runs an MCP tool call in the foreground until it settles or outlasts its
 * auto-background delay. Past the delay — or when queued messages are sent now — it
 * becomes a background task that keeps running on its own abort, detached from
 * the turn, and reports its result once as a task notification.
 */
async function runMcpCallWithAutoBackground(
  call: McpToolCall,
  serverAwaitsAnswer: (serverName: string) => boolean,
): Promise<ToolResult> {
  const delayMs = mcpAutoBackgroundMs(call.transportType);
  if (delayMs === 0) {
    const outcome = await call.start({ signal: call.signal, progressSink: call.progressSink });
    return toolResultOfOutcome(call.toolUseId, outcome);
  }

  const own = new AbortController();
  const relayAbort = () => own.abort(call.signal?.reason);
  if (call.signal?.aborted === true) relayAbort();
  else call.signal?.addEventListener("abort", relayAbort, { once: true });
  let inForeground = true;
  const turnSink = call.progressSink;
  const progressSink: ToolProgressSink | undefined =
    turnSink &&
    ((progress) => {
      if (inForeground) turnSink(progress);
    });
  const startedAt = Date.now();
  const running = call.start({ signal: own.signal, progressSink });

  const handoff = await awaitHandoff(call, running, delayMs, () =>
    serverAwaitsAnswer(call.serverName),
  );
  call.signal?.removeEventListener("abort", relayAbort);
  inForeground = false;
  // A turn stopped while the timer ran out still owns its call: it settles here.
  if (handoff === "settled" || call.signal?.aborted === true) {
    return toolResultOfOutcome(call.toolUseId, await running);
  }

  const task = startMcpTask({
    serverName: call.serverName,
    toolName: call.toolName,
    parentToolCallId: call.toolUseId,
    startedAt,
    ownerId: call.ownerId,
    sessionId: call.sessionId,
  });
  const releaseController = backgroundControllers.register(call.toolUseId, {
    taskId: task.id,
    signal: () => {},
    isBackgrounded: () => true,
    abort: () => own.abort(),
  });
  void running.then((outcome) => {
    settleBackgroundCall(call, task.id, outcome);
    releaseController();
  });
  return {
    tool_use_id: call.toolUseId,
    content: handoffText(task, handoff, Date.now() - startedAt),
    meta: { kind: "mcp_background", task_id: task.id },
  };
}

/**
 * Stops every MCP call still running in the background as its session ends;
 * the session they would report to is gone, so none of them notifies.
 */
export function stopBackgroundMcpCalls(): void {
  for (const task of listRunning()) {
    if (task.kind !== "mcp") continue;
    cancelTaskTree(taskRunRef(task), { reason: "Session ended", suppressRootNotification: true });
  }
}

/**
 * The auto-background runner; `serverAwaitsAnswer` tells whether a server is
 * waiting on the user's answer to one of its questions.
 */
export function createMcpAutoBackgroundRunner(
  serverAwaitsAnswer: (serverName: string) => boolean,
): McpCallRunner {
  return (call) => runMcpCallWithAutoBackground(call, serverAwaitsAnswer);
}

/** Every MCP tool call of this session goes through the auto-background runner. */
export function serveMcpAutoBackground(): () => void {
  return installMcpCallRunner(createMcpAutoBackgroundRunner(hasPendingElicitation));
}
