import type { BackgroundTask } from "@/engine/background/tasks/background.ts";
import * as bgTasks from "@/engine/background/tasks/background.ts";
import { persistWorkflowRun } from "@/engine/background/workflows/runtime/history/snapshot.ts";
import {
  getWorkflowTask,
  killWorkflowTask,
} from "@/engine/background/workflows/runtime/store/store.ts";
import { localWindowTurn } from "@/engine/computer-use/access.ts";
import { computerUseSignal } from "@/engine/computer-use/session.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { stopBackgroundShell } from "@/engine/tools/builtins/background.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import TaskStopSchema from "@/harness/tools/TaskStop/tool.json" with { type: "json" };
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

interface TaskWireIdInput {
  task_id?: unknown;
  shell_id?: unknown;
}

export function coerceTaskStopInput(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const obj: Record<string, unknown> = { ...raw };
  for (const variant of ["taskId", "id"] as const) {
    if (!(variant in obj)) continue;
    if (obj.task_id === undefined) obj.task_id = obj[variant];
    delete obj[variant];
  }
  return obj;
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

function okText(toolUseId: string, text: string): ToolResult {
  return { tool_use_id: toolUseId, content: text };
}

function stoppedTaskResult(taskId: string, taskType: string, command: string): string {
  return JSON.stringify({
    message: `Successfully stopped task: ${taskId} (${command})`,
    task_id: taskId,
    task_type: taskType,
    command,
  });
}

function resolveBackgroundTask(idOrName: string): { task?: BackgroundTask; error?: string } {
  const exact = bgTasks.get(idOrName);
  if (exact) return { task: exact };

  const matches = bgTasks
    .list()
    .filter(
      (task) =>
        task.kind === "agent" &&
        task.status === "running" &&
        (task.agentName === idOrName || task.agentId === idOrName),
    );
  if (matches.length === 1) return { task: matches[0]! };
  if (matches.length > 1) {
    return {
      error: `Multiple running agents match "${idOrName}": ${matches.map((task) => task.id).join(", ")}. Use the task ID.`,
    };
  }
  return {};
}

export const TaskStop: ToolHandler = {
  schema: {
    name: TaskStopSchema.name,
    description: TaskStopSchema.description,
    inputSchema: TaskStopSchema.inputSchema,
  },
  isConcurrencySafe: true,
  coerceInput: coerceTaskStopInput,
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as TaskWireIdInput;
    const taskId =
      typeof args.task_id === "string"
        ? args.task_id
        : typeof args.shell_id === "string"
          ? args.shell_id
          : null;
    if (!taskId) return err(call.id, "task_id is required");
    const bgLookup = resolveBackgroundTask(taskId);
    if (bgLookup.error) return err(call.id, bgLookup.error);
    const bgTask = bgLookup.task;
    if (bgTask) {
      if (
        bgTask.kind === "computer-use" &&
        (ctx.sessionId !== bgTask.sessionId ||
          localWindowTurn.getStore()?.sessionId !== ctx.sessionId ||
          !computerUseSignal(ctx.sessionId) ||
          ctx.agentId !== undefined ||
          ctx.agentOwnerId !== undefined ||
          ctx.workflowAgent ||
          ctx.isForkChild)
      )
        return err(call.id, "Window task unavailable.");
      const resolvedTaskId = bgTask.id;
      const parkedAgent =
        bgTask.kind === "agent" &&
        bgTask.status === "completed" &&
        bgTasks.hasRunningAgentDescendant(resolvedTaskId);
      if (bgTask.status !== "running" && !parkedAgent) {
        return err(call.id, `Task ${resolvedTaskId} is not running (status: ${bgTask.status})`);
      }
      if (ctx.agentOwnerId !== undefined && bgTask.ownerId !== ctx.agentOwnerId) {
        const ownerLabel =
          bgTask.ownerId === undefined ? "the main session" : `agent ${bgTask.ownerId}`;
        return err(
          call.id,
          `Task ${resolvedTaskId} is owned by ${ownerLabel}; agent ${ctx.agentOwnerId} cannot stop it.`,
        );
      }
      if (bgTask.kind === "shell") {
        // Only the caller sees the tool result. A different owner needs the stop to wake up.
        const notifyOwner =
          bgTask.ownerId !== undefined &&
          bgTask.ownerId !== ctx.agentOwnerId &&
          emitQueue.isOwnerRegistered(bgTask.ownerId);
        const stopped = stopBackgroundShell(resolvedTaskId, {
          reason: "Killed by parent agent",
          ...(notifyOwner ? { stopCause: "main_session" } : { suppressRootNotification: true }),
        });
        if ("error" in stopped) return err(call.id, stopped.error);
        await stopped.stopped;
      } else {
        // A stopped MCP call is reported by this result alone, like a shell.
        const reportedHere = parkedAgent || bgTask.kind === "mcp";
        bgTasks.cancelTaskTree(bgTasks.taskRunRef(bgTask), {
          reason: "Killed by parent agent",
          ...(parkedAgent ? { includeDetached: true } : {}),
          ...(reportedHere ? { suppressRootNotification: true } : {}),
        });
      }
      return okText(
        call.id,
        stoppedTaskResult(
          resolvedTaskId,
          bgTaskTypeLabel(bgTask),
          bgTask.command ?? bgTask.description ?? bgTask.agentName,
        ),
      );
    }
    const workflowTask = getWorkflowTask(taskId);
    if (workflowTask) {
      if (workflowTask.status !== "running" && workflowTask.status !== "paused") {
        return err(call.id, `Task ${taskId} is not running (status: ${workflowTask.status})`);
      }
      if (ctx.agentOwnerId !== undefined && workflowTask.ownerId !== ctx.agentOwnerId) {
        const ownerLabel =
          workflowTask.ownerId === undefined ? "the main session" : `agent ${workflowTask.ownerId}`;
        return err(
          call.id,
          `Task ${taskId} is owned by ${ownerLabel}; agent ${ctx.agentOwnerId} cannot stop it.`,
        );
      }
      // TaskStop is always invoked as a tool call the model itself makes —
      // there is no code path where a literal user action reaches this
      // handler directly (a real user-driven kill goes through the
      // keybinding that calls killWorkflowTask itself) — so this stop is
      // never user-initiated.
      killWorkflowTask(taskId);
      const postTask = getWorkflowTask(taskId);
      if (postTask) {
        await persistWorkflowRun({
          cwd: ctx.cwd,
          sessionId: ctx.sessionId,
          runId: workflowTask.workflowRunId,
          task: postTask,
        });
      }
      return okText(
        call.id,
        stoppedTaskResult(
          taskId,
          "local_workflow",
          workflowTask.description ?? workflowTask.workflowName,
        ),
      );
    }
    return err(call.id, `No task found with ID: ${taskId}`);
  },
};

function bgTaskTypeLabel(task: ReturnType<typeof bgTasks.get>): string {
  if (!task) return "unknown";
  if (task.kind === "computer-use") return "computer_use";
  if (task.kind === "shell") return "local_bash";
  return task.kind === "mcp" ? "mcp_task" : "local_agent";
}
