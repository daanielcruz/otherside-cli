import {
  agentTaskRoute,
  type BackgroundTask,
  list as listBackgroundTasks,
  type ParkedAnswer,
  subscribeCompletion as subscribeBackgroundCompletion,
  subscribeParkedAnswer as subscribeBackgroundParkedAnswer,
  subscribe as subscribeBackgroundTasks,
  taskFinalStatus,
} from "@/engine/background/tasks/background.ts";
import { subscribeWorkflowCompletion } from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { windowFailureFromContent } from "@/engine/computer-use/failure.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { matchesSession } from "@/engine/queue/priority.ts";
import { applyAgentIdentityToTranscript } from "@/engine/session/record/transcript-update.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import {
  type MonitorEventRow,
  subscribeMonitorEventRows,
} from "@/engine/tools/builtins/monitor/watch.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import { compactRunningRef, runningRef } from "@/store/turn-run/index.ts";
import { elapsedMs } from "@/ui/transcript/stats.ts";

export function workflowNoticeReplayKey(taskId: string): string {
  return `wf:${taskId}`;
}

export function backgroundTaskNoticeIdentity(taskId: string, runGeneration: number): string {
  return `bg:${taskId}:${runGeneration}`;
}

export function backgroundTaskNoticeData(task: BackgroundTask): Record<string, unknown> {
  const status = taskFinalStatus(task.status);
  return {
    taskKind: task.monitor !== undefined ? "monitor" : task.kind,
    status,
    ...computerUseFailureData(task),
    description: task.kind === "computer-use" ? "" : (task.description ?? task.agentName),
    durationMs: task.endedAt !== undefined ? task.endedAt - task.startedAt : 0,
    taskId: task.id,
    toolUseId: task.parentToolCallId,
    ...(task.monitor?.producedOutput === true ? { producedOutput: true } : {}),
    ...(task.kind === "shell" && task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.stopCause !== undefined ? { stopCause: task.stopCause } : {}),
    ...(task.mcpFailure !== undefined ? { mcpFailure: task.mcpFailure } : {}),
    ...(task.kind === "agent" && status === "failed" && task.error !== undefined
      ? { error: task.error }
      : {}),
    ...commandForkNoticeData(task, status === "completed" ? task.result?.content : undefined),
  };
}

function computerUseFailureData(task: BackgroundTask) {
  const failure =
    task.kind === "computer-use" && taskFinalStatus(task.status) === "failed"
      ? windowFailureFromContent(task.result?.content)
      : undefined;
  return failure ? { failure } : {};
}

// A command's fork has no tool row to hold its answer, so its completion row
// carries it: the one place the user reads what the command produced.
function commandForkNoticeData(
  task: BackgroundTask,
  answer: string | undefined,
): Record<string, unknown> {
  if (task.kind !== "agent" || task.commandName === undefined) return {};
  return {
    commandName: task.commandName,
    ...(answer !== undefined && answer.length > 0 ? { result: answer } : {}),
  };
}

/**
 * An agent's answer while commands it started keep it alive: the line says it
 * waits on its own work, over the time it ran until it answered.
 */
export function parkedAnswerNoticeData(
  task: BackgroundTask,
  answer: string,
): Record<string, unknown> {
  return {
    ...backgroundTaskNoticeData(task),
    ...commandForkNoticeData(task, answer),
    durationMs: (task.answeredAt ?? task.startedAt) - task.startedAt,
    waitsOnOwnWork: true,
  };
}

export function workflowTaskNoticeData(task: WorkflowTaskLifecycle): Record<string, unknown> {
  const status = taskFinalStatus(task.status);
  return {
    taskKind: "workflow",
    status,
    description: task.title ?? task.description ?? task.workflowName,
    durationMs: elapsedMs(task.startedAt, task.endedAt),
    taskId: task.id,
    ...(status === "failed" && task.error !== undefined ? { error: task.error } : {}),
  };
}

/**
 * The notification queue as this projection needs it: when a completion reached
 * the model, whether one is still waiting, and when either fact changes.
 */
export interface CompletionQueueBridge {
  wasReplayKeyConsumed: (replayKey: string) => boolean;
  hasPendingAutoTurn: (sessionId?: string) => boolean;
  subscribe: (listener: () => void) => () => void;
  onDrain: (listener: () => void) => () => void;
}

const LIVE_QUEUE_BRIDGE: CompletionQueueBridge = {
  wasReplayKeyConsumed: (replayKey) => emitQueue.wasReplayKeyConsumed(replayKey),
  hasPendingAutoTurn: emitQueue.hasPendingAutoTurn,
  subscribe: (listener) => emitQueue.subscribe(() => listener()),
  onDrain: (listener) => emitQueue.onDrain(() => listener()),
};

export interface StringViewBackgroundCompletionDeps {
  /** A resume or clear changes the id while the subscription stays live. */
  session?: { readonly id: string };
  requestRepaint: () => void;
  /** The single resume driver; called only while the turn is terminally idle. */
  requestBackgroundResume?: () => void;
  queue?: CompletionQueueBridge;
  isTurnBusy?: () => boolean;
  listBackgroundTasks?: () => BackgroundTask[];
  subscribeBackgroundTasks?: (listener: () => void) => () => void;
  subscribeBackgroundCompletion?: (listener: (task: BackgroundTask) => void) => () => void;
  subscribeBackgroundParkedAnswer?: (
    listener: (task: BackgroundTask, answer: ParkedAnswer) => void,
  ) => () => void;
  subscribeWorkflowCompletion?: (listener: (task: WorkflowTaskLifecycle) => void) => () => void;
  subscribeMonitorEventRows?: (listener: (row: MonitorEventRow) => void) => () => void;
  getTranscriptEntries?: () => readonly TranscriptEntry[];
  updateTranscript?: (
    updater: (entries: readonly TranscriptEntry[]) => readonly TranscriptEntry[],
  ) => void;
}

function applyBackgroundAgentIdentities(
  tasks: readonly BackgroundTask[],
  entries: readonly TranscriptEntry[],
): readonly TranscriptEntry[] {
  let next = entries;
  for (const task of tasks) {
    if (task.kind !== "agent" || !task.isBackgrounded) continue;
    const run = agentTaskRoute(task);
    if (!run) continue;
    next = applyAgentIdentityToTranscript(next, task.parentToolCallId, {
      ...run,
      ...(task.agentName ? { name: task.agentName } : {}),
    });
  }
  return next;
}

function backgroundNoticeEntry(task: BackgroundTask): TranscriptEntry {
  const notice = backgroundTaskNoticeData(task);
  const identity = backgroundTaskNoticeIdentity(task.id, task.runGeneration);
  return {
    id: `n_${identity}`,
    kind: "task_notice",
    text: JSON.stringify(notice),
    isError: notice.status === "failed",
  };
}

function parkedAnswerNoticeEntry(
  task: BackgroundTask,
  { content, replayKey }: ParkedAnswer,
): TranscriptEntry {
  return {
    id: `n_${replayKey}`,
    kind: "task_notice",
    text: JSON.stringify(parkedAnswerNoticeData(task, content)),
    isError: false,
  };
}

function workflowNoticeEntry(task: WorkflowTaskLifecycle): TranscriptEntry {
  const notice = workflowTaskNoticeData(task);
  return {
    id: `wn_${task.id}`,
    kind: "task_notice",
    text: JSON.stringify(notice),
    isError: notice.status === "failed",
  };
}

function monitorEventEntry(row: MonitorEventRow): TranscriptEntry {
  return { id: `n_${row.replayKey}`, kind: "task_notice", text: row.text, isError: false };
}

function projectsToMainTranscript(task: BackgroundTask): boolean {
  if (!task.isBackgrounded || task.isSidechain === true) return false;
  // Nobody is notified of it, so its row would wait for a delivery that never comes.
  if (task.terminalNotification === "discarded") return false;
  return task.ownerId === undefined || task.terminalNotification === "main";
}

interface CompletionNotice {
  entry: TranscriptEntry;
  replayKey: string;
  sessionId: string | undefined;
}

export function activateStringViewBackgroundCompletions(
  deps: StringViewBackgroundCompletionDeps,
): () => void {
  const listTasks = deps.listBackgroundTasks ?? listBackgroundTasks;
  const subscribeTasks = deps.subscribeBackgroundTasks ?? subscribeBackgroundTasks;
  const subscribeTaskCompletion =
    deps.subscribeBackgroundCompletion ?? subscribeBackgroundCompletion;
  const subscribeParkedAnswer =
    deps.subscribeBackgroundParkedAnswer ?? subscribeBackgroundParkedAnswer;
  const subscribeWorkflow = deps.subscribeWorkflowCompletion ?? subscribeWorkflowCompletion;
  const subscribeMonitorRows = deps.subscribeMonitorEventRows ?? subscribeMonitorEventRows;
  const readTranscript = deps.getTranscriptEntries ?? getTranscriptEntries;
  const updateTranscript = deps.updateTranscript ?? transcriptActions.update;
  const queue = deps.queue ?? LIVE_QUEUE_BRIDGE;
  const isTurnBusy = deps.isTurnBusy ?? (() => runningRef.current || compactRunningRef.current);
  const projectedNoticeIds = new Set(
    readTranscript()
      .filter((entry) => entry.kind === "task_notice")
      .map((entry) => entry.id),
  );
  // A completion notice belongs to the transcript at the moment the model
  // actually receives it, not when the task ended: an idle session parks it
  // until the queue is drained, so the visible log and the conversation carry
  // the same event at the same point.
  const parked: CompletionNotice[] = [];

  const updateAndRepaint = (
    updater: (entries: readonly TranscriptEntry[]) => readonly TranscriptEntry[],
  ): void => {
    let changed = false;
    updateTranscript((entries) => {
      const next = updater(entries);
      changed = next !== entries;
      return next;
    });
    if (changed) deps.requestRepaint();
  };

  const stampAgentIdentities = (): void => {
    const tasks = listTasks().filter((task) => matchesSession(task, deps.session?.id));
    updateAndRepaint((entries) => applyBackgroundAgentIdentities(tasks, entries));
  };

  const appendOnce = (notice: CompletionNotice): void => {
    const { entry } = notice;
    if (!matchesSession(notice, deps.session?.id) || projectedNoticeIds.has(entry.id)) return;
    projectedNoticeIds.add(entry.id);
    updateAndRepaint((entries) =>
      entries.some((candidate) => candidate.id === entry.id) ? entries : [...entries, entry],
    );
  };

  const appendOrPark = (notice: CompletionNotice): void => {
    const { entry, replayKey } = notice;
    if (projectedNoticeIds.has(entry.id)) return;
    if (queue.wasReplayKeyConsumed(replayKey)) {
      appendOnce(notice);
      return;
    }
    if (parked.some((candidate) => candidate.entry.id === entry.id)) return;
    parked.push(notice);
  };

  // Parked notices keep completion order when they land, so the transcript reads
  // in the order the tasks actually finished.
  const flushConsumed = (): void => {
    const ready = parked.filter((candidate) => queue.wasReplayKeyConsumed(candidate.replayKey));
    if (ready.length === 0) return;
    const stillParked = parked.filter(
      (candidate) => !queue.wasReplayKeyConsumed(candidate.replayKey),
    );
    parked.length = 0;
    parked.push(...stillParked);
    for (const candidate of ready) appendOnce(candidate);
  };

  // Waking the model is the same event as showing the notice: only a terminally
  // idle turn with a pending auto-turn resumes, so a live turn keeps ownership
  // and the notification rides its own drain instead of a second one.
  const resumeWhenIdle = (): void => {
    if (isTurnBusy() || !queue.hasPendingAutoTurn(deps.session?.id)) return;
    deps.requestBackgroundResume?.();
  };

  stampAgentIdentities();
  const unsubscribeTasks = subscribeTasks(stampAgentIdentities);
  const unsubscribeTaskCompletion = subscribeTaskCompletion((task) => {
    stampAgentIdentities();
    if (!projectsToMainTranscript(task)) return;
    appendOrPark({
      entry: backgroundNoticeEntry(task),
      replayKey: backgroundTaskNoticeIdentity(task.id, task.runGeneration),
      sessionId: task.sessionId,
    });
    resumeWhenIdle();
  });
  const unsubscribeParkedAnswer = subscribeParkedAnswer((task, answer) => {
    if (!projectsToMainTranscript(task)) return;
    appendOrPark({
      entry: parkedAnswerNoticeEntry(task, answer),
      replayKey: answer.replayKey,
      sessionId: task.sessionId,
    });
    resumeWhenIdle();
  });
  const unsubscribeWorkflow = subscribeWorkflow((task) => {
    if (task.ownerId !== undefined) return;
    appendOrPark({
      entry: workflowNoticeEntry(task),
      replayKey: workflowNoticeReplayKey(task.id),
      sessionId: task.sessionId,
    });
    resumeWhenIdle();
  });
  // A subagent's monitor tells its owner, not the main conversation.
  const unsubscribeMonitorRows = subscribeMonitorRows((row) => {
    if (row.ownerId !== undefined) return;
    appendOrPark({
      entry: monitorEventEntry(row),
      replayKey: row.replayKey,
      sessionId: row.sessionId,
    });
    resumeWhenIdle();
  });
  const unsubscribeQueue = queue.subscribe(() => {
    flushConsumed();
    resumeWhenIdle();
  });
  const unsubscribeDrain = queue.onDrain(flushConsumed);

  return () => {
    unsubscribeTasks();
    unsubscribeTaskCompletion();
    unsubscribeParkedAnswer();
    unsubscribeWorkflow();
    unsubscribeMonitorRows();
    unsubscribeQueue();
    unsubscribeDrain();
  };
}
