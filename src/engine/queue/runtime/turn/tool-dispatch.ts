import {
  runWithPermissionProbe,
  runWithPermissionResolver,
} from "@/engine/agents/agent-context.ts";
import { get as getAgentDef } from "@/engine/agents/registry.ts";
import {
  detachTaskForRun as bgDetachTaskForRun,
  startTask as bgStartTask,
  type TaskRunRef,
  taskRunRef,
} from "@/engine/background/tasks/background.ts";
import * as bgControllers from "@/engine/background/tasks/background-controllers.ts";
import { wrapNotificationForModel } from "@/engine/background/tasks/notification.ts";
import { routeForkEventToTask } from "@/engine/background/tasks/progress.ts";
import { listEnabledHookHandlers } from "@/engine/plugins/registry.ts";
import { QuotaExhaustedError } from "@/engine/providers/_shared/retry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { DrainedNotification } from "@/engine/queue/priority.ts";
import { contextRoomFor } from "@/engine/queue/runtime/compact/support.ts";
import { partitionForConcurrency } from "@/engine/queue/runtime/concurrency.ts";
import { goalHeardFromUser } from "@/engine/queue/runtime/goal-after-turn.ts";
import { TOOL_RESULT_INTERRUPTED } from "@/engine/queue/runtime/interruption-text.ts";
import { mergeAsyncStreams } from "@/engine/queue/runtime/merge-async-streams.ts";
import { deliverNestedInstructions } from "@/engine/queue/runtime/nested-memory.ts";
import { drainOrphanInterrupts } from "@/engine/queue/runtime/orphan-synth.ts";
import {
  resolvePermission,
  runsWithoutPrompt,
} from "@/engine/queue/runtime/permission-resolution.ts";
import { turnNotice } from "@/engine/queue/runtime/turn-notice.ts";
import { queuedInputBlocks } from "@/engine/queue/runtime/turn-prompts.ts";
import {
  CONVERSATION_ENDED_MESSAGE,
  conversationEnded,
} from "@/engine/session/conversation-end.ts";
import { appendRecord, nowIso } from "@/engine/session/index.ts";
import { acknowledgeNotification } from "@/engine/session/notification-store.ts";
import { agentRouteFields } from "@/engine/session/record/transcript-update.ts";
import {
  isUnownedNotification,
  taskNoticeTextFromNotification,
} from "@/engine/session/transcript/record-format.ts";
import {
  foldTextIntoToolResult,
  lastFoldableToolResult,
} from "@/engine/session/transcript/tool-result-fold.ts";
import { createBashMessageBatch } from "@/engine/tools/builtins/bash-message-batch.ts";
import { dispatch as dispatchTool } from "@/engine/tools/pipeline.ts";
import { maxConcurrentToolUses } from "@/kernel/config/tool-use-concurrency.ts";
import { firePostToolBatchHooks, handlersFromConfig } from "@/kernel/hooks/handler.ts";
import { AsyncStream } from "@/kernel/std/stream/async.ts";
import type {
  AgentEvent,
  BackgroundController,
  BackgroundMoveCause,
  DrainedQueuedMessage,
} from "@/kernel/std/types/events.ts";
import { type ContentBlock, type ToolCall, toolResultText } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  commitDispatchToolResult,
  type DispatchEntry,
  declinedSiblingResult,
  settleDispatch,
  stageDispatchTaskCompletion,
  TurnCancelledError,
} from "./dispatch-settle.ts";
import type { TurnLoopHost } from "./types.ts";

const BASH_PROMOTION_HANDOFF_GRACE_MS = 250;

/**
 * Records notifications the model just received. One no background task owns has
 * no completion row of its own, so its summary becomes the row.
 */
export async function* deliverNotificationRecords(
  host: TurnLoopHost,
  notifications: readonly DrainedNotification[],
): AsyncGenerator<AgentEvent> {
  const identity = { id: host.deps.session.id, storageCwd: host.deps.session.storageCwd };
  for (const { text, agentMessage, notificationId, agentRun } of notifications) {
    await appendRecord(host.deps.session, {
      type: "attachment",
      ts: nowIso(),
      attachment: {
        type: "queued_command",
        prompt: text,
        commandMode: "task-notification",
        isMeta: true,
        ...(notificationId !== undefined ? { notificationId } : {}),
      },
      ...(agentMessage !== undefined ? { agentMessage: agentMessage.addressing } : {}),
      ...(agentRun ? agentRouteFields(agentRun) : {}),
    })
      .then(() => {
        if (notificationId !== undefined) acknowledgeNotification(identity, notificationId);
      })
      .catch(() => {});
    if (agentMessage !== undefined) {
      yield { kind: "agent_message_delivered", ...agentMessage };
    } else if (isUnownedNotification(text)) {
      yield { kind: "notification_delivered", summary: taskNoticeTextFromNotification(text) };
    }
  }
}

export function createConcurrencyWindow(
  limit: number,
): <T>(task: () => Promise<T>, releaseSignal?: Promise<unknown>) => Promise<T> {
  const pending: Array<() => void> = [];
  const maxActive = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  let active = 0;

  return <T>(task: () => Promise<T>, releaseSignal?: Promise<unknown>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        active += 1;
        const result = Promise.resolve().then(task);
        const release = releaseSignal ? Promise.race([result, releaseSignal]) : result;
        release
          .catch(() => {})
          .finally(() => {
            active -= 1;
            pending.shift()?.();
          });
        result.then(resolve, reject);
      };

      if (active < maxActive) start();
      else pending.push(start);
    });
}

export async function* dispatchTurnToolCalls(args: {
  host: TurnLoopHost;
  controller: AbortController;
  toolCalls: ToolCall[];
  ctx: RequestContext;
  /**
   * Whether THIS turn was stopped. The host's flag alone is not enough: a newer
   * turn resets it, and a stopped turn still settling its calls must not read
   * that reset as permission to start or report them.
   */
  cancelled: () => boolean;
}): AsyncGenerator<AgentEvent, "continue" | "stop"> {
  const { host, controller, toolCalls, cancelled } = args;
  const contextRoom = contextRoomFor(
    host.deps.session.messages,
    () => host.deps.getLastUsage?.() ?? null,
    args.ctx,
  );
  const bashMessageBatch = createBashMessageBatch();
  const ctx: RequestContext = {
    ...args.ctx,
    ...(contextRoom === undefined ? {} : { contextRoom }),
    bashMessageBatch,
  };
  const resultBlocks: ContentBlock[] = [];
  const taskBoundaryEntries: DispatchEntry[] = [];
  // A call the user turned down at its prompt ends the turn: the calls queued
  // behind it never start and the model is not asked to go on.
  let stopsTurn = false;
  // Once the user declines a call without directions, no call of the response that
  // has not run yet runs: each returns the decline in its place, in the same batch.
  const batch = { declined: false };
  try {
    for (const group of partitionForConcurrency(toolCalls)) {
      bashMessageBatch.openGroup();
      if (batch.declined && !cancelled()) {
        yield* skipDeclinedCalls(group, resultBlocks);
        continue;
      }
      if (stopsTurn) break;
      const dispatchEntries: DispatchEntry[] = [];
      const runInWindow = createConcurrencyWindow(maxConcurrentToolUses());
      for (const call of group) {
        if (cancelled()) {
          yield {
            kind: "tool_dispatch_start",
            id: call.id,
            name: call.name,
            input: call.input,
          };
          resultBlocks.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: TOOL_RESULT_INTERRUPTED,
            is_error: true,
          });
          appendRecord(host.deps.session, {
            type: "tool_result",
            ts: nowIso(),
            call_id: call.id,
            result: TOOL_RESULT_INTERRUPTED,
            is_error: true,
          }).catch(() => {});
          continue;
        }
        const queue = new AsyncStream<AgentEvent>();
        const flags: DispatchEntry["flags"] & {
          executing: boolean;
          executingSince: number | undefined;
        } = {
          backgrounded: false,
          dispatchDone: false,
          settled: false,
          executing: false,
          executingSince: undefined,
        };
        let backgroundResolve: (() => void) | null = null;
        const backgroundPromise = new Promise<void>((resolve) => {
          backgroundResolve = resolve;
        });
        const abortController = new AbortController();
        let bgTaskId: string | undefined;
        let bgRun: TaskRunRef | undefined;
        const isAgentTool = call.name === "Agent";
        const isBashTool = call.name === "Bash";
        const isBackgroundable = isAgentTool || isBashTool;
        let moveCause: BackgroundMoveCause | undefined;
        const toolController: BackgroundController = {
          signal: (cause = "user") => {
            if (flags.backgrounded) return;
            flags.backgrounded = true;
            moveCause = cause;
            if (bgRun !== undefined) bgDetachTaskForRun(bgRun);
            host.activeToolAbortControllers.delete(abortController);
            backgroundResolve?.();
            queue.signal();
          },
          isBackgrounded: () => flags.backgrounded,
          moveCause: () => moveCause,
          ...(ctx.agentOwnerId !== undefined ? { ownerId: ctx.agentOwnerId } : {}),
          hasStarted: () => flags.executing,
          ...(isBashTool
            ? { canMoveNow: () => bgControllers.pastProgressThreshold(flags.executingSince) }
            : {}),
          abort: () => {
            abortController.abort();
            backgroundResolve?.();
            queue.signal();
          },
          signaled: backgroundPromise,
        };
        host.activeToolAbortControllers.add(abortController);

        if (isAgentTool) {
          const inputObj = (call.input ?? {}) as {
            subagent_type?: unknown;
            description?: unknown;
            prompt?: unknown;
          };
          const slug =
            typeof inputObj.subagent_type === "string" ? inputObj.subagent_type : "general-purpose";
          const agentName = getAgentDef(slug)?.name ?? slug;
          const description =
            typeof inputObj.description === "string" ? inputObj.description : undefined;
          const prompt = typeof inputObj.prompt === "string" ? inputObj.prompt : undefined;
          const task = bgStartTask({
            parentToolCallId: call.id,
            lifecycleMode: "linked",
            agentName,
            agentId: slug,
            cwd: ctx.cwd,
            sessionId: ctx.sessionId,
            ...(description !== undefined ? { description } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
          });
          bgTaskId = task.id;
          bgRun = taskRunRef(task);
          toolController.taskId = task.id;
        }
        const releaseController = isBackgroundable
          ? bgControllers.register(call.id, toolController)
          : () => {};

        const childTaskIdMap = new Map<string, string>();

        const ctxWithSink: RequestContext = {
          ...ctx,
          abortSignal: abortController.signal,
          parentMessages: host.deps.session.messages,
          progressSink: (progress) => {
            queue.push({ kind: "tool_dispatch_progress", id: call.id, name: call.name, progress });
          },
          eventSink: (event) => {
            const tagged = { ...event, parentToolCallId: event.parentToolCallId ?? call.id };
            queue.push(tagged);
            const resolvedTaskId =
              (event.parentToolCallId && childTaskIdMap.get(event.parentToolCallId)) || bgTaskId;
            if (resolvedTaskId) routeForkEventToTask(resolvedTaskId, event);
          },
          backgroundController: toolController,
          onExecutionStart: () => {
            flags.executing = true;
            flags.executingSince = Date.now();
          },
          bgTaskId,
          childTaskIdMap,
        };
        const permissionDeps = {
          agentDeps: host.deps,
          injections: host.injections,
          sessionAllowedToolPatterns: host.sessionAllowedToolPatterns,
        };
        const turnPermissionResolver = (toolCall: ToolCall) =>
          resolvePermission(permissionDeps, toolCall);
        const turnPermissionProbe = (toolCall: ToolCall) =>
          runsWithoutPrompt(permissionDeps, toolCall);
        const dispatchPromise = runInWindow(
          () => {
            if (flags.skippedByDecline) return Promise.resolve(declinedSiblingResult(call.id));
            flags.started = true;
            queue.push({
              kind: "tool_dispatch_start",
              id: call.id,
              name: call.name,
              input: call.input,
            });
            return runWithPermissionResolver(turnPermissionResolver, () =>
              runWithPermissionProbe(turnPermissionProbe, () =>
                dispatchTool(call, ctxWithSink, {
                  permission: turnPermissionResolver,
                  hooks: [...handlersFromConfig(host.deps.config), ...listEnabledHookHandlers()],
                }),
              ),
            ).then((result) => {
              flags.answered = true;
              // Before the call gives its room back, so a call waiting for it never starts.
              if (result.declinedByUser === true) {
                batch.declined = true;
                declineUnansweredCalls(dispatchEntries);
              }
              return result;
            });
          },
          isBackgroundable ? backgroundPromise : undefined,
        ).finally(() => {
          host.activeToolAbortControllers.delete(abortController);
          flags.dispatchDone = true;
          queue.signal();
          backgroundResolve?.();
        });
        dispatchPromise.catch(() => {});

        const entry: DispatchEntry = {
          call,
          queue,
          abortController,
          isAgentTool,
          isBackgroundable,
          bgTaskId,
          ...(bgRun !== undefined ? { bgRun } : {}),
          releaseController,
          toolResultCommitted: false,
          flags,
          backgroundPromise,
          dispatchPromise,
          outcome: Promise.resolve({ kind: "failed", error: null }),
        };
        entry.outcome = settleDispatch(host, entry, cancelled, ctx);
        dispatchEntries.push(entry);
        taskBoundaryEntries.push(entry);
      }

      const { merged, done, isDrained } = mergeAsyncStreams({
        sources: dispatchEntries.map((entry) => ({
          queue: entry.queue,
          isDone: () => entry.flags.settled,
        })),
      });
      for await (const ev of merged.iterate(isDrained)) yield ev;
      await done;

      for (const entry of dispatchEntries) {
        const { call, isBackgroundable } = entry;
        const outcome = await entry.outcome;
        if (outcome.kind === "backgrounded") {
          resultBlocks.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: outcome.placeholder,
            ...(entry.isAgentTool ? {} : { is_error: false }),
          });
          continue;
        }
        if (outcome.kind === "failed") {
          const status = yield* handleFailedDispatch({
            host,
            entry,
            outcome,
            resultBlocks,
            cancelled,
          });
          if (isBackgroundable) entry.releaseController?.();
          if (status === "stop") return "stop";
          continue;
        }
        resultBlocks.push(outcome.block);
        if (outcome.stopsTurn) stopsTurn = true;
      }
      if (conversationEnded(host.deps.session)) {
        stopsTurn = true;
        controller.abort("end_conversation");
        yield turnNotice(host.deps.session, CONVERSATION_ENDED_MESSAGE, "notice");
      }
    }
  } finally {
    try {
      yield* finalizeToolDispatchBatch({
        host,
        cancelled,
        controller,
        toolCalls,
        ctx,
        resultBlocks,
        stopsTurn,
      });
    } finally {
      for (const entry of taskBoundaryEntries) commitDispatchToolResult(entry);
    }
  }
  if (stopsTurn) {
    return "stop";
  }
  return "continue";
}

/**
 * Stops the calls of a group that have no result yet once the user declined one of
 * them without directions: a call at its prompt or running is aborted, one waiting for room never starts,
 * and each settles with the decline. A call that already answered, the declined one
 * included, keeps its own result, and one the user moved to the background goes on.
 */
function declineUnansweredCalls(entries: readonly DispatchEntry[]): void {
  for (const { flags, abortController } of entries) {
    if (flags.answered || flags.settled || flags.backgrounded) continue;
    flags.skippedByDecline = true;
    abortController.abort();
  }
}

/** The calls of a group after the declined one: none runs, each returns the decline. */
function* skipDeclinedCalls(
  calls: readonly ToolCall[],
  resultBlocks: ContentBlock[],
): Generator<AgentEvent> {
  for (const call of calls) {
    const result = declinedSiblingResult(call.id);
    resultBlocks.push({ type: "tool_result", ...result });
    yield {
      kind: "tool_dispatch_skipped",
      id: call.id,
      name: call.name,
      input: call.input,
      content: toolResultText(result.content),
    };
  }
}

function* handleFailedDispatch(args: {
  host: TurnLoopHost;
  entry: DispatchEntry;
  outcome: Extract<Awaited<DispatchEntry["outcome"]>, { kind: "failed" }>;
  resultBlocks: ContentBlock[];
  cancelled: () => boolean;
}): Generator<AgentEvent, "continue" | "stop"> {
  const { host, entry, outcome, resultBlocks } = args;
  const err = outcome.error;
  const interrupted = args.cancelled() || err instanceof TurnCancelledError;
  if (entry.bgTaskId) {
    stageDispatchTaskCompletion(entry, {
      content: interrupted
        ? TOOL_RESULT_INTERRUPTED
        : `error: ${err instanceof Error ? err.message : String(err)}`,
      isError: true,
      ...(interrupted ? { killed: true, userInitiated: true } : {}),
    });
  }
  if (interrupted) {
    if (entry.flags.started !== true) {
      yield {
        kind: "tool_dispatch_start",
        id: entry.call.id,
        name: entry.call.name,
        input: entry.call.input,
      };
    }
    resultBlocks.push({
      type: "tool_result",
      tool_use_id: entry.call.id,
      content: TOOL_RESULT_INTERRUPTED,
      is_error: true,
    });
    appendRecord(host.deps.session, {
      type: "tool_result",
      ts: nowIso(),
      call_id: entry.call.id,
      result: TOOL_RESULT_INTERRUPTED,
      is_error: true,
    }).catch(() => {});
    return "continue";
  }
  if (err instanceof QuotaExhaustedError) {
    yield {
      kind: "quota_exhausted",
      provider: err.provider,
      model: err.model,
      resetEpochMs: err.resetEpochMs,
      message: err.message,
    };
    host.cancel();
    return "stop";
  }
  throw err;
}

async function* finalizeToolDispatchBatch(args: {
  host: TurnLoopHost;
  cancelled: () => boolean;
  controller: AbortController;
  toolCalls: ToolCall[];
  ctx: RequestContext;
  resultBlocks: ContentBlock[];
  /** Messages typed meanwhile stay queued: they open the next turn instead. */
  stopsTurn: boolean;
}): AsyncGenerator<AgentEvent> {
  const { host, cancelled, controller, toolCalls, ctx, resultBlocks, stopsTurn } = args;
  const seen = new Set(resultBlocks.map((b) => (b as { tool_use_id: string }).tool_use_id));
  for (const item of drainOrphanInterrupts({ toolCalls, seen })) emitQueue.emit(item);
  let queuedMessages: DrainedQueuedMessage[] = [];
  let deliveryFailure: { error: unknown } | undefined;
  if (!cancelled() && !controller.signal.aborted && !stopsTurn) {
    try {
      queuedMessages = (await host.pendingUserInputDrainer?.()) ?? [];
    } catch (error) {
      // The input stays queued; the batch's results still join the conversation
      // before the failure ends the turn.
      deliveryFailure = { error };
    }
  }
  if (queuedMessages.length > 0) {
    goalHeardFromUser(host.deps.session.id);
    resultBlocks.push(...queuedInputBlocks(queuedMessages));
  }
  const toolLoopEndDrain = emitQueue.drainForBoundary("tool_loop_end", host.deps.session.id);
  const notificationBlockTexts = new Set(
    toolLoopEndDrain.notifications.map((notification) =>
      wrapNotificationForModel(notification.text),
    ),
  );
  for (const block of toolLoopEndDrain.llmBlocks) {
    if (
      queuedMessages.length === 0 &&
      block.type === "text" &&
      notificationBlockTexts.has(block.text)
    ) {
      const foldTarget = lastFoldableToolResult(resultBlocks);
      if (foldTarget !== null) {
        foldTextIntoToolResult(foldTarget, block.text);
        continue;
      }
    }
    resultBlocks.push(block);
  }
  yield* deliverNotificationRecords(host, toolLoopEndDrain.notifications);
  for (const call of toolCalls) {
    if (seen.has(call.id)) continue;
    if (resultBlocks.some((b) => (b as { tool_use_id?: string }).tool_use_id === call.id)) {
      continue;
    }
    resultBlocks.push({
      type: "tool_result",
      tool_use_id: call.id,
      content: TOOL_RESULT_INTERRUPTED,
      is_error: true,
    });
  }
  if (!cancelled() && !controller.signal.aborted) {
    yield* deliverNestedInstructions(host.deps, toolCalls, resultBlocks);
  }
  if (toolCalls.length > 0) {
    await firePostToolBatchHooks(host.deps.config, {
      kind: "postToolBatch",
      ctx: {
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        toolCalls: toolCalls.map((call) => {
          const response = resultBlocks.find(
            (block) => block.type === "tool_result" && block.tool_use_id === call.id,
          );
          return {
            tool_name: call.name,
            tool_input: call.input,
            tool_use_id: call.id,
            ...(response?.type === "tool_result" ? { tool_response: response.content } : {}),
          };
        }),
      },
    });
  }
  if (resultBlocks.length > 0) {
    host.deps.session.messages.push({ role: "user", content: resultBlocks });
  }
  if (deliveryFailure) throw deliveryFailure.error;
  if (queuedMessages.length > 0) yield { kind: "queued_input_drained", messages: queuedMessages };
}
