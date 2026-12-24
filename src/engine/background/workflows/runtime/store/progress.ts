import type { WorkflowProgressItem } from "@/engine/background/workflows/runtime/store/types.ts";

export interface WorkflowProgressSummary {
  done: number;
  failedCount: number;
  stoppedCount: number;
  skippedCount: number;
  running: boolean;
  total: number;
  complete: boolean;
}

export function tallyWorkflowProgress(
  events: WorkflowProgressItem[],
  agentCount = 0,
): WorkflowProgressSummary {
  let seen = 0;
  let done = 0;
  let failedCount = 0;
  let stoppedCount = 0;
  let skippedCount = 0;
  let running = false;
  for (const event of events) {
    if (event.type !== "workflow_agent") continue;
    seen++;
    if (event.state === "done") {
      done++;
    } else if (event.state === "error") {
      if (event.skipped === true) {
        skippedCount++;
      } else if (event.stopped === true) {
        stoppedCount++;
      } else {
        failedCount++;
      }
    } else {
      running = true;
    }
  }
  const total = Math.max(agentCount, seen);
  const complete =
    !running && seen > 0 && done + skippedCount + failedCount + stoppedCount >= total;
  return { done, skippedCount, failedCount, stoppedCount, running, total, complete };
}

export function workflowCountText(done: number, total: number, skipped = 0): string {
  return `${done}/${total}${skipped > 0 ? ` · ${skipped} skipped` : ""}`;
}
