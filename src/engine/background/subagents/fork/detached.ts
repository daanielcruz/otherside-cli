import type { PermissionResolver } from "@/engine/agents/agent-context.ts";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import {
  completeTaskForRun,
  setForkId,
  startTask,
  taskRunRef,
} from "@/engine/background/tasks/background.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import {
  agentRunRoute,
  ensureChildTaskIdMap,
  resolveTaskIdForForkEvent,
  routeForkEventToTask,
} from "@/engine/background/tasks/progress.ts";
import type { BackgroundController, ForkEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { SubagentResult } from "./types.ts";

export interface DetachedForkLaunch {
  /** What the agents strip, the tasks panel and the completion summary call it. */
  name: string;
  /** The type label the agents strip shows for the row. */
  agentId: string;
  description: string;
  prompt: string;
  /** Keys the run's stop handle; unique among live runs. */
  parentToolCallId: string;
  commandName?: string;
  ctx: RequestContext;
  permissionResolver?: PermissionResolver;
  /** Runs the fork under the detached context; its id is the task's id. */
  run: (runCtx: RequestContext, forkId: string) => Promise<SubagentResult>;
}

export interface DetachedForkHandle {
  agentId: string;
  name: string;
}

/**
 * Starts a fork as a background agent nobody waits on: it gets a task row the
 * agents strip and the tasks panel show, a stop handle those surfaces reach,
 * and its completion becomes the task's notification. The caller gets the
 * handle back at once; the run settles on its own.
 */
export function launchDetachedFork(launch: DetachedForkLaunch): DetachedForkHandle {
  const { ctx } = launch;
  const task = startTask({
    parentToolCallId: launch.parentToolCallId,
    agentName: launch.name,
    agentId: launch.agentId,
    ...(launch.commandName !== undefined ? { commandName: launch.commandName } : {}),
    description: launch.description,
    prompt: launch.prompt,
    ...agentRunRoute(ctx),
    cwd: ctx.originalCwd ?? ctx.cwd,
    sessionId: ctx.sessionId,
    isBackgrounded: true,
    lifecycleMode: "detached",
  });
  const agentId = task.id;
  setForkId(agentId, agentId);
  const runRef = taskRunRef(task);
  const abortController = new AbortController();
  const taskController: BackgroundController = {
    taskId: agentId,
    signal: () => {},
    isBackgrounded: () => true,
    abort: () => abortController.abort(),
  };
  const releaseController = backgroundControllers.register(task.parentToolCallId, taskController);
  // Nested Agent spawns under this fork register into the same map so their
  // tool/token events land on the grandchild row instead of the depth-1 parent.
  const childTaskIdMap = ensureChildTaskIdMap(ctx);

  const eventSink = (event: ForkEvent): void => {
    const taskId = resolveTaskIdForForkEvent(event, agentId, childTaskIdMap);
    routeForkEventToTask(taskId, event);
    ctx.eventSink?.(event);
  };
  const runCtx: RequestContext = {
    ...ctx,
    bgTaskId: agentId,
    childTaskIdMap,
    abortSignal: abortController.signal,
    eventSink,
  };

  // A run the user stopped is already settled as killed, so its late result
  // lands on a finished run and changes nothing.
  const execute = async (): Promise<void> => {
    try {
      const result = await launch.run(runCtx, agentId);
      completeTaskForRun(runRef, { content: result.output, isError: result.isError });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      completeTaskForRun(runRef, { content: message, isError: true });
    } finally {
      releaseController();
    }
  };

  if (launch.permissionResolver) {
    void runWithPermissionResolver(launch.permissionResolver, execute);
  } else {
    void execute();
  }

  return { agentId, name: launch.name };
}
