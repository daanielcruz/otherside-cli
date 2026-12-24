import { type BackgroundTask, list as listTasks, taskFinalStatus } from "./tasks/background.ts";
import {
  buildAgentSummary,
  buildBashSummary,
  buildMcpCallSummary,
  buildWorkflowSummary,
} from "./tasks/notification.ts";
import { knownTaskLogPath } from "./tasks/output-files.ts";
import {
  activeTaskActionId,
  aggregateSubtreeProgress,
  visibleSubtreeActions,
} from "./tasks/progress.ts";
import { buildMergedPhases } from "./workflows/runtime/progress/merge.ts";
import { listWorkflowTasks } from "./workflows/runtime/store/store.ts";
import type {
  WorkflowAgentStatus,
  WorkflowTaskLifecycle,
} from "./workflows/runtime/store/types.ts";

function taskStatus(task: BackgroundTask) {
  if (task.status === "error") return "failed";
  if (task.status === "killed") return "cancelled";
  if (task.status === "running" && task.parkedAt !== undefined) return "waiting";
  return task.status;
}

function taskSummary(task: BackgroundTask): string | undefined {
  if (task.status === "running") return undefined;
  const description = task.description ?? task.command ?? task.agentName;
  const status = taskFinalStatus(task.status);
  const options = {
    byUser: task.stoppedByUser === true,
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.stopCause ? { stopCause: task.stopCause } : {}),
    ...(task.mcpFailure ? { mcpFailure: task.mcpFailure } : {}),
  };
  if (task.kind === "agent") return buildAgentSummary(description, status, options);
  if (task.kind === "mcp") return buildMcpCallSummary(description, status, options);
  return buildBashSummary(description, status, options);
}

function taskIdentity(task: BackgroundTask) {
  const summary = taskSummary(task);
  return {
    id: task.id,
    generation: task.runGeneration,
    parentToolCallId: task.parentToolCallId,
    ...(task.parentTaskId ? { parentId: task.parentTaskId } : {}),
    status: taskStatus(task),
    startedAt: task.startedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(task.description !== undefined ? { description: task.description } : {}),
    ...(summary !== undefined ? { summary: singleLine(summary) } : {}),
  };
}

function agentActivity(task: BackgroundTask, tasks: BackgroundTask[]): string {
  const actions = visibleSubtreeActions(task, tasks);
  const active = actions.find((action) => action.id === activeTaskActionId(task, actions));
  if (active) return singleLine(`${active.toolName}(${active.argsLabel})`);
  return taskStatus(task);
}

function agentSnapshot(task: BackgroundTask, tasks: BackgroundTask[]) {
  const subtree = aggregateSubtreeProgress(task.id, tasks);
  return {
    ...taskIdentity(task),
    name: task.agentName,
    ...(task.agentId ? { agentType: task.agentId } : {}),
    ...(task.forkId ? { forkId: task.forkId } : {}),
    ...(task.provider ? { provider: task.provider } : {}),
    ...(task.model ? { model: task.model } : {}),
    ...(task.effort ? { effort: task.effort } : {}),
    ...((task.workingDirectory ?? task.cwd) ? { cwd: task.workingDirectory ?? task.cwd } : {}),
    background: task.isBackgrounded,
    activity: agentActivity(task, tasks),
    usage: {
      inputTokens: task.inputTokens,
      outputTokens: task.outputTokens,
      ...(task.contextTokens !== undefined ? { contextTokens: task.contextTokens } : {}),
    },
    subtreeUsage: subtree,
    ...(task.retry ? { retry: { ...task.retry } } : {}),
    ...(task.quota ? { quota: { ...task.quota } } : {}),
    ...(task.answeredAt !== undefined ? { answeredAt: task.answeredAt } : {}),
  };
}

function taskSnapshot(task: BackgroundTask) {
  const outputFile = knownTaskLogPath(task.id);
  return {
    ...taskIdentity(task),
    kind: task.kind,
    ...(task.command !== undefined ? { command: task.command } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(outputFile !== undefined ? { outputFile } : {}),
  };
}

function workflowAgentState(agent: WorkflowAgentStatus, workflow: WorkflowTaskLifecycle) {
  if (agent.skipped) return "skipped";
  if (agent.state === "done") return "completed";
  if (agent.stopped || workflow.status === "killed") return "cancelled";
  if (agent.state === "error") return "failed";
  if (workflow.status !== "running") return "interrupted";
  return agent.startedAt === undefined ? "waiting" : "running";
}

function workflowSnapshot(workflow: WorkflowTaskLifecycle) {
  const phases = buildMergedPhases(workflow);
  const counts = {
    running: 0,
    waiting: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
    interrupted: 0,
  };
  for (const phase of phases)
    for (const agent of phase.agents) counts[workflowAgentState(agent, workflow)]++;
  const summary =
    workflow.status === "running" ||
    workflow.status === "paused" ||
    workflow.status === "interrupted"
      ? undefined
      : buildWorkflowSummary(workflow.description, workflow.status, {
          byUser: workflow.stoppedByUser === true,
        });
  return {
    id: workflow.id,
    runId: workflow.workflowRunId,
    parentToolCallId: workflow.parentToolCallId,
    ...(workflow.ownerId ? { ownerId: workflow.ownerId } : {}),
    name: workflow.title ?? workflow.workflowName,
    description: workflow.description,
    status: workflow.status,
    agentCount: workflow.agentCount,
    counts,
    totalTokens: workflow.totalTokens,
    totalToolCalls: workflow.totalToolCalls,
    startedAt: workflow.startedAt,
    ...(workflow.endedAt !== undefined ? { endedAt: workflow.endedAt } : {}),
    ...(summary !== undefined ? { summary: singleLine(summary) } : {}),
    phases: phases.map(
      ({ title, status, doneCount, skippedCount, totalCount, tokens, durationMs }) => ({
        title,
        status,
        doneCount,
        ...(skippedCount !== undefined ? { skippedCount } : {}),
        totalCount,
        tokens,
        durationMs,
      }),
    ),
  };
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function sessionActivity(sessionId: string) {
  const tasks = listTasks().filter((task) => task.sessionId === sessionId);
  return {
    agents: tasks.filter((task) => task.kind === "agent").map((task) => agentSnapshot(task, tasks)),
    tasks: tasks.filter((task) => task.kind !== "agent" && task.isBackgrounded).map(taskSnapshot),
    workflows: listWorkflowTasks()
      .filter((task) => task.sessionId === sessionId)
      .map(workflowSnapshot),
  };
}
