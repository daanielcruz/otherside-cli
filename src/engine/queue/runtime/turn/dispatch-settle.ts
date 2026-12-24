import { recordPayloadDiagnostic } from "@/devtools/payload.ts";
import {
  agentRouteForRun,
  type BackgroundTask,
  completeTask as bgCompleteTask,
  completeTaskForRun as bgCompleteTaskForRun,
  list as bgList,
  markBackgrounded as bgMarkBackgrounded,
  markTaskNotified as bgMarkTaskNotified,
  startShellTask as bgStartShellTask,
  type TaskRunRef,
} from "@/engine/background/tasks/background.ts";
import {
  buildAgentLaunchReceipt,
  buildUserBackgroundedShellReceipt,
} from "@/engine/background/tasks/notification.ts";
import { USER_REJECTED_TOOL_RESULT } from "@/engine/queue/runtime/rejection-text.ts";
import { appendRecord, nowIso } from "@/engine/session/index.ts";
import { agentRouteFields } from "@/engine/session/record/transcript-update.ts";
import {
  archiveLargeToolOutput,
  isArchivedOutputNotice,
  outputArchiveThreshold,
} from "@/engine/tool-output-archive/index.ts";
import { captureMcpResultBlocks } from "@/engine/tool-output-archive/mcp-result.ts";
import { resolveToolResultImagesForNonVision } from "@/engine/tools/builtins/image/parse-image.ts";
import { generateTaskId } from "@/kernel/std/id.ts";
import { isAbortError } from "@/kernel/std/stream/abort.ts";
import type { AsyncStream } from "@/kernel/std/stream/async.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import {
  type ContentBlock,
  type ToolCall,
  type ToolResult,
  toolReferenceNames,
  toolResultIsErrorField,
  toolResultText,
} from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { TurnLoopHost } from "./types.ts";

const BASH_PROMOTION_HANDOFF_GRACE_MS = 250;

export interface DispatchEntry {
  call: ToolCall;
  queue: AsyncStream<AgentEvent>;
  abortController: AbortController;
  isAgentTool: boolean;
  isBackgroundable: boolean;
  bgTaskId: string | undefined;
  bgRun?: TaskRunRef;
  releaseController?: () => void;
  toolResultCommitted?: boolean;
  pendingTaskCompletion?: Parameters<typeof bgCompleteTask>[1];
  flags: {
    backgrounded: boolean;
    dispatchDone: boolean;
    settled: boolean;
    /** The call's row and record were opened: it left the concurrency window. */
    started?: boolean;
    /** The call's own result came back, whatever it was. */
    answered?: boolean;
    /** The user declined another call of the batch before this one had its result. */
    skippedByDecline?: boolean;
  };
  backgroundPromise: Promise<void>;
  dispatchPromise: Promise<ToolResult>;
  outcome: Promise<DispatchOutcome>;
}

export type DispatchOutcome =
  | { kind: "backgrounded"; placeholder: string }
  | { kind: "completed"; block: ContentBlock; stopsTurn?: true }
  | { kind: "failed"; error: unknown };

function completeDispatchTask(
  entry: Pick<DispatchEntry, "bgRun" | "bgTaskId">,
  result: Parameters<typeof bgCompleteTask>[1],
): void {
  if (entry.bgRun !== undefined) {
    bgCompleteTaskForRun(entry.bgRun, result);
  } else if (entry.bgTaskId !== undefined) {
    bgCompleteTask(entry.bgTaskId, result);
  }
}

export function stageDispatchTaskCompletion(
  entry: DispatchEntry,
  result: Parameters<typeof bgCompleteTask>[1],
): void {
  entry.pendingTaskCompletion = result;
  if (entry.toolResultCommitted) {
    completeDispatchTask(entry, result);
    delete entry.pendingTaskCompletion;
  }
}

export function commitDispatchToolResult(entry: DispatchEntry): void {
  if (entry.toolResultCommitted) return;
  entry.toolResultCommitted = true;
  if (entry.pendingTaskCompletion !== undefined) {
    completeDispatchTask(entry, entry.pendingTaskCompletion);
    delete entry.pendingTaskCompletion;
  }
}

function agentBackgroundReceipt(entry: DispatchEntry): string {
  if (entry.bgTaskId) bgMarkBackgrounded(entry.bgTaskId);
  return buildAgentLaunchReceipt(entry.bgTaskId ?? entry.call.id);
}

/**
 * The result of a command the user moved to the background. The command's own
 * account of the move is used when it arrives in time; otherwise a task is opened
 * for the shell and the same sentence names it.
 */
async function shellBackgroundReceipt(entry: DispatchEntry): Promise<string> {
  let handoffTimer: ReturnType<typeof setTimeout> | null = null;
  const handoffTimeout = new Promise<null>((resolve) => {
    handoffTimer = setTimeout(() => {
      handoffTimer = null;
      resolve(null);
    }, BASH_PROMOTION_HANDOFF_GRACE_MS);
  });
  const handoff = await Promise.race([
    entry.dispatchPromise.then((result) =>
      result.meta?.kind === "bash" &&
      result.meta.status === "background" &&
      result.meta.shell_id !== undefined
        ? { shellId: result.meta.shell_id, receipt: toolResultText(result.content) }
        : null,
    ),
    handoffTimeout,
  ]).catch(() => null);
  if (handoffTimer !== null) clearTimeout(handoffTimer);
  entry.bgTaskId = handoff?.shellId ?? ensureBackgroundShellTask(entry.call).id;
  return handoff?.receipt ?? buildUserBackgroundedShellReceipt(entry.bgTaskId);
}

export async function settleDispatch(
  host: TurnLoopHost,
  entry: DispatchEntry,
  cancelled: () => boolean,
  ctx?: RequestContext,
): Promise<DispatchOutcome> {
  const { call, queue, abortController, isAgentTool, isBackgroundable, flags } = entry;
  const finish = (outcome: DispatchOutcome): DispatchOutcome => {
    flags.settled = true;
    queue.signal();
    return outcome;
  };
  try {
    if (isBackgroundable) {
      const verdict = await Promise.race([
        entry.dispatchPromise.then(() => "done" as const),
        entry.backgroundPromise.then(() => "background" as const),
      ]);
      // A call the decline already stopped is not moved: its command is being killed.
      const movable = flags.backgrounded && !flags.dispatchDone && !flags.skippedByDecline;
      if (verdict === "background" && movable) {
        const placeholder = isAgentTool
          ? agentBackgroundReceipt(entry)
          : await shellBackgroundReceipt(entry);
        const llmId = entry.bgTaskId ?? call.id;
        const route = agentRouteForRun(entry.bgRun);
        appendRecord(host.deps.session, {
          type: "tool_result",
          ts: nowIso(),
          call_id: call.id,
          result: placeholder,
          ...(route ? agentRouteFields(route) : {}),
          is_error: false,
          ...(isAgentTool ? {} : { meta: { kind: "bash", status: "background", shell_id: llmId } }),
        }).catch(() => {});
        entry.dispatchPromise
          .then((result) => {
            if (result.meta?.kind === "bash" && result.meta.status === "background") {
              const realId = result.meta.shell_id;
              if (entry.bgTaskId && realId !== undefined && entry.bgTaskId !== realId) {
                bgMarkTaskNotified(entry.bgTaskId);
                bgCompleteTask(entry.bgTaskId, {
                  content: `superseded by shell ${realId}`,
                  isError: false,
                  killed: true,
                });
              }
              return;
            }
            const aborted = abortController.signal.aborted;
            const text = aborted ? "Stopped by user" : toolResultText(result.content);
            const isError = aborted ? false : (result.is_error ?? false);
            if (entry.bgTaskId) {
              stageDispatchTaskCompletion(entry, {
                content: text,
                isError,
                ...(aborted ? { killed: true, userInitiated: true } : {}),
              });
            }
          })
          .catch((err) => {
            const aborted = abortController.signal.aborted || isAbortError(err);
            const msg = err instanceof Error ? err.message : String(err);
            if (entry.bgTaskId) {
              stageDispatchTaskCompletion(entry, {
                content: aborted ? "Stopped by user" : `error: ${msg}`,
                isError: !aborted,
                killed: aborted,
                ...(aborted ? { userInitiated: true } : {}),
              });
            }
          })
          .finally(() => {
            entry.releaseController?.();
          });
        queue.push({
          kind: "tool_dispatch_backgrounded",
          id: call.id,
          name: call.name,
          content: placeholder,
        });
        // The receipt is this call's whole result, so its task ends when the work
        // does, not when the other calls of the response have finished.
        commitDispatchToolResult(entry);
        return finish({ kind: "backgrounded", placeholder });
      }
      entry.releaseController?.();
    }

    const result = await entry.dispatchPromise;
    recordPayloadDiagnostic("tool-handler-result", result.content, {
      toolName: call.name,
      toolUseId: call.id,
    });
    const isMainCommandReceipt =
      result.meta?.kind === "bash" &&
      result.meta.main_command === true &&
      result.meta.status === "background";
    if (cancelled() && !isMainCommandReceipt) {
      return finish({ kind: "failed", error: new TurnCancelledError() });
    }
    if (flags.skippedByDecline) return finish(settleDeclinedSibling(entry));
    const resultText = toolResultText(result.content);
    if (entry.bgTaskId) {
      stageDispatchTaskCompletion(entry, {
        content: resultText,
        isError: result.is_error ?? false,
      });
    }
    let toolResultBlock = await archiveLargeToolOutput(
      {
        type: "tool_result",
        tool_use_id: call.id,
        content: result.content,
        ...toolResultIsErrorField(result.is_error, result.meta),
      },
      call.name,
      outputArchiveThreshold(call.name),
    );
    if (
      ctx !== undefined &&
      !cancelled() &&
      Array.isArray(toolResultBlock.content) &&
      toolResultBlock.content.some((part) => part.type === "image")
    ) {
      toolResultBlock = {
        ...toolResultBlock,
        content: await resolveToolResultImagesForNonVision(ctx, toolResultBlock.content),
      };
    }
    recordPayloadDiagnostic("tool-persisted-result", toolResultBlock.content, {
      toolName: call.name,
      toolUseId: call.id,
    });
    const wasPersisted =
      isArchivedOutputNotice(toolResultBlock.content) && !isArchivedOutputNotice(result.content);
    const toolReferences = toolReferenceNames(toolResultBlock.content);
    const meta =
      result.meta ??
      (await captureMcpResultBlocks({
        toolName: call.name,
        callId: call.id,
        content: toolResultBlock.content,
      }));
    if (cancelled() && !isMainCommandReceipt) {
      return finish({ kind: "failed", error: new TurnCancelledError() });
    }
    queue.push({
      kind: "tool_dispatch_complete",
      id: call.id,
      name: call.name,
      content: toolResultText(toolResultBlock.content),
      resultContent: toolResultBlock.content,
      ...(wasPersisted ? { displayContent: resultText } : {}),
      isError: result.is_error ?? false,
      ...(meta ? { meta } : {}),
      ...(toolReferences.length > 0 ? { toolReferences } : {}),
    });
    return finish({
      kind: "completed",
      block: toolResultBlock,
      ...(result.stopsTurn ? { stopsTurn: true as const } : {}),
    });
  } catch (err) {
    return finish({ kind: "failed", error: err });
  }
}

/**
 * What a call the user never got to answer returns when they declined another call of
 * the same response: the decline itself, since nothing of the batch was meant to go on.
 */
export function declinedSiblingResult(callId: string): ToolResult {
  return { tool_use_id: callId, content: USER_REJECTED_TOOL_RESULT, is_error: true };
}

/**
 * Settles a call the decline caught before its result. One that had already opened
 * completes with the decline; one still waiting for its turn is reported as skipped,
 * so whoever shows it opens its row and record there.
 */
function settleDeclinedSibling(entry: DispatchEntry): DispatchOutcome {
  const { call, queue, flags } = entry;
  const content = USER_REJECTED_TOOL_RESULT;
  if (entry.bgTaskId) {
    stageDispatchTaskCompletion(entry, {
      content,
      isError: true,
      killed: true,
      userInitiated: true,
    });
  }
  queue.push(
    flags.started === true
      ? { kind: "tool_dispatch_complete", id: call.id, name: call.name, content, isError: true }
      : { kind: "tool_dispatch_skipped", id: call.id, name: call.name, input: call.input, content },
  );
  return { kind: "completed", block: { type: "tool_result", ...declinedSiblingResult(call.id) } };
}

export class TurnCancelledError extends Error {
  constructor() {
    super("Interrupted by user");
  }
}

export function ensureBackgroundShellTask(call: ToolCall): BackgroundTask {
  const existing = bgList().find((task) => task.parentToolCallId === call.id);
  if (existing) return existing;
  return bgStartShellTask({
    shellId: generateTaskId("b"),
    command: commandLabelFromInput(call.input, call.name),
    parentToolCallId: call.id,
  });
}

function commandLabelFromInput(input: unknown, fallback: string): string {
  if (isRecord(input) && typeof input.command === "string" && input.command.length > 0) {
    return input.command;
  }
  return fallback;
}
