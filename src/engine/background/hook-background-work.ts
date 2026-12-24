import { tasks as scheduledTasks } from "@/engine/background/cron/index.ts";
import { type BackgroundTask, list as listTasks } from "@/engine/background/tasks/background.ts";
import { isSessionBackgroundWork } from "@/engine/background/tasks/session-work.ts";
import { listWorkflowTasks } from "@/engine/background/workflows/runtime/store/store.ts";
import type {
  HookBackgroundTask,
  HookBackgroundWork,
  HookSessionCron,
} from "@/kernel/hooks/events.ts";
import { clipWithCount } from "@/kernel/std/text/text.ts";

const HOOK_TEXT_LIMIT = 1000;

const TASK_TYPE_LABELS: Record<BackgroundTask["kind"], string> = {
  agent: "subagent",
  shell: "shell",
  mcp: "MCP task",
  "computer-use": "Computer Use",
};

/** The session's background work still running, as Stop and SubagentStop hooks receive it. */
export function backgroundWorkForHooks(sessionId: string): Required<HookBackgroundWork> {
  return {
    backgroundTasks: [...runningTasks(sessionId), ...runningWorkflows(sessionId)],
    sessionCrons: sessionCrons(),
  };
}

function runningTasks(sessionId: string): HookBackgroundTask[] {
  return listTasks()
    .filter(
      (task) =>
        isSessionBackgroundWork(task) &&
        (task.sessionId === undefined || task.sessionId === sessionId),
    )
    .map((task) => ({
      id: task.id,
      type: TASK_TYPE_LABELS[task.kind],
      status: task.status,
      description: clipWithCount(task.description ?? task.agentName, HOOK_TEXT_LIMIT),
      ...taskDetail(task),
    }));
}

function taskDetail(task: BackgroundTask): Partial<HookBackgroundTask> {
  switch (task.kind) {
    case "shell":
      return task.command !== undefined
        ? { command: clipWithCount(task.command, HOOK_TEXT_LIMIT) }
        : {};
    case "agent":
      return task.agentId !== undefined ? { agent_type: task.agentId } : {};
    case "computer-use":
      return {};
    case "mcp":
      return {
        server: task.agentName,
        ...(task.mcpToolName !== undefined ? { tool: task.mcpToolName } : {}),
      };
  }
}

function runningWorkflows(sessionId: string): HookBackgroundTask[] {
  return listWorkflowTasks()
    .filter((task) => task.status === "running" && task.sessionId === sessionId)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((task) => ({
      id: task.id,
      type: "workflow",
      status: task.status,
      description: clipWithCount(task.description, HOOK_TEXT_LIMIT),
      name: task.workflowName,
    }));
}

function sessionCrons(): HookSessionCron[] {
  return scheduledTasks()
    .filter((task) => !task.durable)
    .map((task) => ({
      id: task.id,
      schedule: task.cron,
      recurring: task.recurring,
      prompt: clipWithCount(task.prompt, HOOK_TEXT_LIMIT),
    }));
}
