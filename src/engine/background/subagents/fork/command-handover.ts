import {
  type BackgroundTask,
  get as getTask,
  listRunning,
  runsAsBackgroundAgent,
  subscribeCompletion,
} from "@/engine/background/tasks/background.ts";
import {
  listWorkflowTasks,
  subscribeWorkflowCompletion,
} from "@/engine/background/workflows/runtime/store/store.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { backgroundDeadlineApplies } from "@/engine/tools/_infra/command-analysis/timeouts.ts";
import { passShellToOwner } from "@/engine/tools/builtins/background.ts";

/**
 * How long after its last request an agent that answered still waits for its own
 * commands: a wake within it finds the agent's five-minute prompt cache alive.
 */
const COMMAND_WAIT_LIMIT_MS = 270_000;

let limitMs = COMMAND_WAIT_LIMIT_MS;

export function setCommandWaitLimitForTests(next: number | null): void {
  limitMs = next ?? COMMAND_WAIT_LIMIT_MS;
}

function runningWorkOf(agentId: string): BackgroundTask[] {
  return listRunning().filter((task) => task.ownerId === agentId);
}

/** A paused workflow counts: it goes on once resumed, and tells the agent that launched it. */
function awaitsWorkflow(agentId: string): boolean {
  return listWorkflowTasks().some(
    ({ ownerId, status }) => ownerId === agentId && (status === "running" || status === "paused"),
  );
}

/**
 * Whether nothing but commands holds the agent's run open. A Monitor is there to
 * wake the agent that started it, so it never changes hands. Where commands run
 * under a deadline the session ends with its agents, and nobody is left to take them.
 */
function holdsOnlyCommands(agentId: string): boolean {
  if (backgroundDeadlineApplies() || !runsAsBackgroundAgent(agentId)) return false;
  return runningWorkOf(agentId).every(
    (task) => task.kind === "shell" && task.monitor === undefined,
  );
}

interface ParkedRun {
  agentId: string;
  lastRequestAt: number;
  /** Whether running work of the agent's own still keeps its run open. */
  isHeld: () => boolean;
}

/**
 * Settles true once a parked run has nothing left to wait for: no work of its own
 * still holds it, or only commands do and it has waited its limit for them.
 * Settles false when `signal` ends the wait first.
 */
export function waitForRunRelease(run: ParkedRun, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let limitReached = false;
    const isReleased = (): boolean =>
      !awaitsWorkflow(run.agentId) &&
      (!run.isHeld() || (limitReached && holdsOnlyCommands(run.agentId)));
    const settle = (released: boolean): void => {
      clearTimeout(timer);
      unsubscribeTasks();
      unsubscribeWorkflows();
      signal.removeEventListener("abort", onAbort);
      resolve(released);
    };
    const onAbort = (): void => settle(false);
    const check = (): void => {
      if (isReleased()) settle(true);
    };
    // A workflow the user stopped notifies nobody, so its end is watched here too.
    const unsubscribeTasks = subscribeCompletion(check);
    const unsubscribeWorkflows = subscribeWorkflowCompletion(check);
    const timer = setTimeout(
      () => {
        limitReached = true;
        check();
      },
      Math.max(0, run.lastRequestAt + limitMs - Date.now()),
    );
    // An unref'd timer never fires on Windows while nothing else holds the loop.
    if (process.platform !== "win32") timer.unref();
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The closest caller whose run a command can keep open, or undefined for the main conversation. */
function nearestWaitingCaller(agentId: string): string | undefined {
  let callerId = getTask(agentId)?.ownerId;
  while (
    callerId !== undefined &&
    !(emitQueue.isOwnerRegistered(callerId) && runsAsBackgroundAgent(callerId))
  ) {
    callerId = getTask(callerId)?.ownerId;
  }
  return callerId;
}

/** Passes the commands a background agent still runs to its caller, so its run can end without them. */
export function handOverCommands(agentId: string): readonly BackgroundTask[] {
  const agent = getTask(agentId);
  if (agent === undefined || !holdsOnlyCommands(agentId)) return [];
  const callerId = nearestWaitingCaller(agentId);
  const commands = runningWorkOf(agentId);
  for (const command of commands) {
    passShellToOwner(command.id, callerId, {
      agentId,
      description: agent.description ?? agent.agentName,
    });
  }
  return commands;
}

/** Left in the agent's own conversation, for a later run of it to read. */
export function handedOverCommandsMessage(commands: readonly BackgroundTask[]): string {
  const listed = commands.map(
    ({ id, description, agentName }) => `- ${id}: ${description ?? agentName}`,
  );
  return [
    "These background commands outlived your turn. They keep running under your caller, who is notified when they end. You will not be:",
    listed.join("\n"),
  ].join("\n\n");
}
