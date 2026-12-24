import {
  computeNextCronRun,
  cronToHuman,
  parseCronExpression,
  type ScheduledTask,
  tasks as scheduledTasks,
} from "@/engine/background/cron/index.ts";
import {
  type BackgroundTask,
  type BackgroundTaskKind,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import { isSessionBackgroundWork } from "@/engine/background/tasks/session-work.ts";
import { listWorkflowTasks } from "@/engine/background/workflows/runtime/store/store.ts";
import { formatDuration } from "@/kernel/std/text/format.ts";
import { startedByText } from "@/ui/panels/background-tasks/detail-lines.ts";
import { truncateToWidth } from "@/ui/transcript/tool-render/format.ts";

const DETAIL_WIDTH = 50;

/** One row of the work leaving would stop: what kind it is, and which one. */
export interface ExitItem {
  label: string;
  detail: string;
}

/**
 * How a shell is named: by the command it runs, the way /exit lists it, or by the
 * description its call gave it, the way the exit keys list it.
 */
export type ShellNaming = "command" | "description";

const TASK_LABELS: Readonly<Record<BackgroundTaskKind, string>> = {
  agent: "subagent",
  shell: "shell",
  mcp: "MCP task",
  "computer-use": "Computer Use",
};

/** The first line only, cut to the detail width; a dropped line still shows its ellipsis. */
function detailText(text: string): string {
  const newline = text.indexOf("\n");
  const firstLine = newline === -1 ? text : `${text.slice(0, newline)}…`;
  return truncateToWidth(firstLine, DETAIL_WIDTH);
}

function taskText(task: BackgroundTask, shellNaming: ShellNaming): string {
  if (task.kind === "shell" && shellNaming === "command" && task.command !== undefined) {
    return task.command.replace(/\s+/g, " ").trim();
  }
  return task.description ?? task.prompt ?? task.agentName;
}

function largestUnit(ms: number): string {
  return formatDuration(ms).split(" ")[0] ?? "0s";
}

function scheduleText(task: ScheduledTask, now: number): string {
  if (task.recurring) return cronToHuman(task.cron);
  const fields = parseCronExpression(task.cron);
  const nextRun =
    task.scheduledFor ??
    (fields && computeNextCronRun(fields, new Date(task.createdAt))?.getTime());
  if (typeof nextRun !== "number") return cronToHuman(task.cron);
  return `Runs once in ${largestUnit(Math.max(0, nextRun - now))}`;
}

/**
 * Work that ends with this process: running background shells, agents and MCP
 * calls, an agent's own included and named after it, running workflows, and
 * scheduled tasks kept only for this session. A durable scheduled task is saved
 * with the project and outlives the exit.
 */
export function exitBackgroundItems(shellNaming: ShellNaming, now = Date.now()): ExitItem[] {
  const allTasks = listBackgroundTasks();
  const tasks = allTasks.filter(isSessionBackgroundWork).map((task) => {
    const startedBy = startedByText(task, allTasks);
    const detail = detailText(taskText(task, shellNaming));
    return {
      label: TASK_LABELS[task.kind],
      detail: startedBy === undefined ? detail : `${detail} · ${detailText(startedBy)}`,
    };
  });
  const workflows = listWorkflowTasks()
    .filter((workflow) => workflow.status === "running")
    .sort((left, right) => left.startedAt - right.startedAt)
    .map((workflow) => ({ label: "workflow", detail: detailText(workflow.description) }));
  const scheduled = scheduledTasks()
    .filter((task) => !task.durable)
    .map((task) => ({
      label: "scheduled task",
      detail: `${scheduleText(task, now)} · ${detailText(task.prompt)}`,
    }));
  return [...tasks, ...workflows, ...scheduled];
}
