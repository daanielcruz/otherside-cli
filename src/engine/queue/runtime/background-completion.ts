import {
  list as listTasks,
  subscribe as subscribeTasks,
} from "@/engine/background/tasks/background.ts";
import {
  listWorkflowTasks,
  subscribeWorkflowTasks,
} from "@/engine/background/workflows/runtime/store/store.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { matchesSession } from "@/engine/queue/priority.ts";

export function hasBlockingSessionTask(sessionId?: string): boolean {
  return (
    listTasks().some(
      (task) =>
        matchesSession(task, sessionId) &&
        task.ownerId === undefined &&
        (task.kind === "agent" || task.kind === "mcp") &&
        task.isBackgrounded &&
        task.status === "running",
    ) ||
    listWorkflowTasks().some(
      (task) =>
        matchesSession(task, sessionId) && task.ownerId === undefined && task.status === "running",
    )
  );
}

export function waitForSessionTaskChange(signal?: AbortSignal, sessionId?: string): Promise<void> {
  const ready = () =>
    signal?.aborted ||
    emitQueue.hasPendingAutoTurn(sessionId) ||
    !hasBlockingSessionTask(sessionId);
  if (ready()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let unsubscribeTasks = (): void => {};
    let unsubscribeWorkflows = (): void => {};
    let unsubscribeQueue = (): void => {};
    const finish = (): void => {
      if (settled) return;
      settled = true;
      unsubscribeTasks();
      unsubscribeWorkflows();
      unsubscribeQueue();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const check = (): void => {
      if (ready()) finish();
    };
    unsubscribeTasks = subscribeTasks(check);
    unsubscribeWorkflows = subscribeWorkflowTasks(check);
    unsubscribeQueue = emitQueue.subscribe(check);
    signal?.addEventListener("abort", finish, { once: true });
    check();
  });
}
