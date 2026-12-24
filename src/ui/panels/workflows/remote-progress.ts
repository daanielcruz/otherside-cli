import {
  WORKFLOW_PROGRESS_MAX_FAILURES,
  type WorkflowProgressFailure,
  type WorkflowProgressPayload,
  type WorkflowProgressPhase,
} from "@/backend/index.ts";
import {
  type MergedPhase,
  tallyWorkflowAgentCounts,
} from "@/engine/background/workflows/runtime/progress/merge.ts";
import type {
  WorkflowAgentStatus,
  WorkflowTaskLifecycle,
} from "@/engine/background/workflows/runtime/store/types.ts";
import type { AgentDisplayStatus } from "@/ui/chrome/progress/glyphs.ts";
import { currentPhaseTitle } from "@/ui/chrome/progress/workflow-row.ts";
import {
  agentStatusLabel,
  liveItem,
  mergedPhases,
  type WorkflowListItem,
  workflowRecoveryCounts,
} from "@/ui/panels/workflows/items.ts";

const REFUSAL_CATEGORY = "refusal";
const UNCATEGORIZED_FAILURE = "error";

type AgentTally = Record<AgentDisplayStatus, number>;

function emptyTally(): AgentTally {
  return { queued: 0, running: 0, done: 0, failed: 0, skipped: 0, interrupted: 0 };
}

function failureOf(agent: WorkflowAgentStatus, phase: string): WorkflowProgressFailure {
  const provider = agent.route?.provider ?? agent.provider;
  const model = agent.route?.model ?? agent.model;
  return {
    label: agent.label,
    phase,
    category: agent.failureCategory ?? UNCATEGORIZED_FAILURE,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

function phaseRow(phase: MergedPhase, tally: AgentTally): WorkflowProgressPhase {
  return {
    title: phase.title,
    status: phase.status === "not-started" ? "pending" : phase.status,
    done: phase.doneCount,
    running: tally.running,
    failed: tally.failed,
    total: phase.totalCount,
  };
}

/** When the run last moved: its end once settled, else its latest agent progress. */
function lastMovedAt(item: WorkflowListItem): number {
  if (item.status !== "running") return item.startTime + item.durationMs;
  let latest = item.startTime;
  for (const entry of item.workflowProgress) {
    if (entry.type === "workflow_agent" && entry.lastProgressAt > latest) {
      latest = entry.lastProgressAt;
    }
  }
  return latest;
}

/**
 * One run as the companion shows it. Every count comes from the same merge, agent
 * status labels and recovery split the `/workflows` detail reads, so both agree.
 */
export function workflowProgressPayload(input: {
  item: WorkflowListItem;
  sessionId: string;
  callId: string;
}): WorkflowProgressPayload {
  const { item, sessionId, callId } = input;
  const workflowActive = item.status === "running";
  const phases = mergedPhases(item);
  const counts = tallyWorkflowAgentCounts({ phases, declaredAgentCount: item.agentCount });
  const totals = emptyTally();
  const failures: WorkflowProgressFailure[] = [];
  let failuresTotal = 0;
  let refused = 0;
  const phaseRows = phases.map((phase) => {
    const tally = emptyTally();
    for (const agent of phase.agents) {
      const status = agentStatusLabel({ agent, workflowActive });
      tally[status] += 1;
      totals[status] += 1;
      if (status !== "failed") continue;
      failuresTotal += 1;
      if (agent.failureCategory === REFUSAL_CATEGORY) refused += 1;
      if (failures.length < WORKFLOW_PROGRESS_MAX_FAILURES) {
        failures.push(failureOf(agent, phase.title));
      }
    }
    return phaseRow(phase, tally);
  });
  const recovery = workflowRecoveryCounts(item);
  return {
    session_id: sessionId,
    run_id: item.runId,
    call_id: callId,
    name: item.name,
    status: item.status,
    current_phase: currentPhaseTitle(phases),
    phases: phaseRows,
    totals: {
      done: counts.doneAgents,
      running: totals.running,
      queued: totals.queued,
      failed: totals.failed - refused,
      refused,
      skipped: counts.skippedAgents ?? 0,
      stopped: totals.interrupted,
      total: counts.totalAgents,
    },
    ...(recovery !== undefined ? { recovery } : {}),
    failures,
    failures_total: failuresTotal,
    started_at: new Date(item.startTime).toISOString(),
    updated_at: new Date(lastMovedAt(item)).toISOString(),
  };
}

/** The runs this session launched, each projected for the companion. */
export function sessionWorkflowProgress(
  tasks: readonly WorkflowTaskLifecycle[],
  sessionId: string,
): WorkflowProgressPayload[] {
  return tasks
    .filter((task) => task.sessionId === sessionId)
    .map((task) =>
      workflowProgressPayload({ item: liveItem(task), sessionId, callId: task.parentToolCallId }),
    );
}
