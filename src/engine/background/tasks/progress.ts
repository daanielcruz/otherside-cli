import { sessionSignInIds } from "@/engine/accounts/session-sign-in.ts";
import { previewArgs } from "@/engine/queue/runtime/args-preview.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import type { AgentRunRoute } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isExtraSignInId } from "@/kernel/storage/extra-sign-ins.ts";
import {
  addUsage,
  appendAction,
  appendAssistantText,
  type BackgroundTask,
  type BackgroundTaskAction,
  completeAction,
  discardAssistantText,
  failAction,
  setForkId,
  setRoute,
  setTaskStreamingOutput,
  setTaskThinking,
  setUsageSnapshot,
} from "./background.ts";

export function visibleSubtreeActions(
  task: BackgroundTask,
  allTasks: readonly BackgroundTask[],
  limit = 5,
): BackgroundTaskAction[] {
  const actions: BackgroundTaskAction[] = [];
  const pending = [task.id];
  const seenIds = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || seenIds.has(id)) continue;
    seenIds.add(id);
    const current = allTasks.find((candidate) => candidate.id === id);
    if (!current) continue;
    actions.push(...current.actions);
    for (const child of allTasks) {
      if (child.parentTaskId === id) pending.push(child.id);
    }
  }
  const recent = actions.slice(-limit);
  const seen = new Set(recent.map((action) => action.id));
  const running = actions.filter((action) => action.running && !seen.has(action.id));
  return [...recent, ...running].sort((a, b) => a.ts - b.ts);
}

export function activeTaskActionId(
  task: BackgroundTask,
  actions: BackgroundTaskAction[],
): string | undefined {
  const running = [...actions].reverse().find((action) => action.running);
  if (running) return running.id;
  return task.status === "running" ? actions.at(-1)?.id : undefined;
}

export interface SubtreeProgress {
  inputTokens: number;
  outputTokens: number;
  toolUses: number;
  tokenCount: number;
}

/** Sum tokens and tool uses for a task and every descendant under parentTaskId. */
export function aggregateSubtreeProgress(
  rootId: string,
  tasks: readonly BackgroundTask[],
): SubtreeProgress {
  const childrenByParent = new Map<string, string[]>();
  const byId = new Map<string, BackgroundTask>();
  for (const task of tasks) {
    byId.set(task.id, task);
    if (task.parentTaskId === undefined) continue;
    const list = childrenByParent.get(task.parentTaskId);
    if (list) list.push(task.id);
    else childrenByParent.set(task.parentTaskId, [task.id]);
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let toolUses = 0;
  const pending = [rootId];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const task = byId.get(id);
    if (!task) continue;
    inputTokens += task.inputTokens;
    outputTokens += task.outputTokens;
    toolUses += task.actions.length;
    const children = childrenByParent.get(id);
    if (children) {
      for (const childId of children) pending.push(childId);
    }
  }
  return {
    inputTokens,
    outputTokens,
    toolUses,
    tokenCount: inputTokens + outputTokens,
  };
}

/**
 * Resolve which background task owns a fork event. Nested agents share one
 * childTaskIdMap keyed by the Agent tool-call id that spawned them; without
 * the map every nested event collapses onto the depth-1 parent.
 */
export function resolveTaskIdForForkEvent(
  event: ForkEvent,
  fallbackTaskId: string,
  childTaskIdMap?: Map<string, string>,
): string {
  if (event.parentToolCallId === undefined || childTaskIdMap === undefined) {
    return fallbackTaskId;
  }
  return childTaskIdMap.get(event.parentToolCallId) ?? fallbackTaskId;
}

/** Ensure ctx carries a mutable childTaskIdMap so nested Agent spawns can register. */
export function ensureChildTaskIdMap(ctx: RequestContext): Map<string, string> {
  if (ctx.childTaskIdMap !== undefined) return ctx.childTaskIdMap;
  const map = new Map<string, string>();
  ctx.childTaskIdMap = map;
  return map;
}

/** Read only the selected id for the resolved request provider, never the credential. */
export function agentRunRoute(
  ctx: Pick<RequestContext, "provider" | "model" | "sessionId" | "cwd" | "originalCwd">,
): AgentRunRoute {
  const { provider, model, sessionId, cwd, originalCwd } = ctx;
  if (!sessionId) return { provider, model };
  const id = sessionSignInIds({ sessionId, cwd, originalCwd })[provider];
  const signInId = id ?? null;
  return {
    provider,
    model,
    ...(signInId === null || isExtraSignInId(signInId) ? { signInId } : {}),
  };
}

/** Apply a live fork event onto a single background-task row. */
export function routeForkEventToTask(taskId: string, event: ForkEvent): void {
  if (event.kind === "fork_thinking_delta") {
    setTaskThinking(taskId, true);
    return;
  }
  if (event.kind === "fork_tool_dispatch_start") {
    setTaskStreamingOutput(taskId, false);
    appendAction(taskId, {
      id: event.toolCallId,
      toolName: event.toolName,
      argsLabel: previewArgs(event.input),
      running: true,
      ts: Date.now(),
    });
    return;
  }
  if (event.kind === "fork_tool_dispatch_complete") {
    if (event.isError) failAction(taskId, event.toolCallId);
    else completeAction(taskId, event.toolCallId);
    return;
  }
  if (event.kind === "fork_start") {
    setRoute(taskId, event, event.effort);
    setForkId(taskId, event.forkId);
    return;
  }
  if (event.kind === "fork_usage") {
    if (event.isSnapshot) setUsageSnapshot(taskId, event);
    else addUsage(taskId, event);
    return;
  }
  if (event.kind === "fork_text_delta") {
    setTaskStreamingOutput(taskId, true);
    appendAssistantText(taskId, event.text);
    return;
  }
  if (event.kind === "fork_stream_reset") {
    setTaskStreamingOutput(taskId, false);
    discardAssistantText(taskId, event.discardedChars);
  }
}
