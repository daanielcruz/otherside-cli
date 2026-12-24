import type { BackgroundTask } from "./background.ts";

/**
 * An agent that has answered its owner and stays alive only for background
 * commands of its own. Its turn is over: it is done, not running work, and the
 * commands it waits on are listed as work of their own.
 */
export function isAnsweredAgent(
  task: BackgroundTask,
): task is BackgroundTask & { kind: "agent"; answeredAt: number } {
  return task.kind === "agent" && task.answeredAt !== undefined;
}

/** Running in the background of this session, whichever conversation started it. */
export function isSessionBackgroundWork(task: BackgroundTask): boolean {
  return task.isBackgrounded && task.status === "running" && !isAnsweredAgent(task);
}

/** Every background shell running in this session: the main conversation's and every agent's. */
export function sessionBackgroundShells(tasks: readonly BackgroundTask[]): BackgroundTask[] {
  return tasks.filter((task) => task.kind === "shell" && isSessionBackgroundWork(task));
}

/**
 * The owner a conversation's background work carries: none for the main
 * conversation, the agent's fork (or its task id before it has one) for an agent.
 */
export function conversationOwnerKey(agent: BackgroundTask | undefined): string | undefined {
  return agent === undefined ? undefined : (agent.forkId ?? agent.id);
}

/** The agent whose conversation started `task`, or undefined when the main one did. */
export function owningAgent(
  task: BackgroundTask,
  tasks: readonly BackgroundTask[],
): BackgroundTask | undefined {
  if (task.ownerId === undefined) return undefined;
  return tasks.find(
    (candidate) => candidate.kind === "agent" && conversationOwnerKey(candidate) === task.ownerId,
  );
}
