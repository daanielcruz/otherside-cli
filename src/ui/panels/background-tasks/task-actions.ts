import {
  type BackgroundTask,
  completeTask,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import { SHELLS, stopBackgroundShell } from "@/engine/tools/builtins/background.ts";

export function killTask(task: BackgroundTask): void {
  if (task.kind === "shell") {
    if (SHELLS.has(task.id)) {
      stopBackgroundShell(task.id, {
        reason: "Killed by user",
        userInitiated: true,
      });
      return;
    }
    completeTask(task.id, {
      content: "Killed by user",
      isError: false,
      killed: true,
      userInitiated: true,
    });
    return;
  }
  stopTaskForUser(task);
}

/**
 * The stop-all chord's reach: live agent runs and nothing else. A shell keeps its
 * process — the hint offered to stop agents, and a background shell outlives the
 * agent that started it.
 */
export function killAllRunningAgents(tasks: BackgroundTask[]): number {
  let killed = 0;
  for (const task of tasks) {
    if (task.kind === "agent" && task.status === "running") {
      killTask(task);
      killed += 1;
    }
  }
  return killed;
}
