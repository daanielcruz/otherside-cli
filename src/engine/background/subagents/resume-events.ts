import {
  type BackgroundTask,
  get as getBackgroundTask,
  type TaskRunRef,
} from "@/engine/background/tasks/background.ts";
import { routeForkEventToTask } from "@/engine/background/tasks/progress.ts";
import type { ForkEvent, ForkEventSink } from "@/kernel/std/types/events.ts";

export function activeTaskForRun(run: TaskRunRef): BackgroundTask | undefined {
  const current = getBackgroundTask(run.taskId);
  if (
    current?.runGeneration !== run.generation ||
    current.runToken !== run.token ||
    current.status !== "running"
  ) {
    return undefined;
  }
  return current;
}

export function routeResumedEvent(run: TaskRunRef, event: ForkEvent, sink?: ForkEventSink): void {
  const current = activeTaskForRun(run);
  if (!current) return;
  sink?.(event);
  if (!("forkId" in event)) return;
  // Nested Agent calls use their own task id as fork id, including under a resumed parent.
  if (event.forkId !== (current.forkId ?? run.taskId)) {
    const child = getBackgroundTask(event.forkId);
    if (child && child.parentToolCallId === event.parentToolCallId)
      routeForkEventToTask(child.id, event);
    return;
  }
  routeForkEventToTask(run.taskId, event);
}
