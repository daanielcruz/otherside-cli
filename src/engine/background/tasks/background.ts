import { windowFailureFromContent } from "@/engine/computer-use/failure.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { agentTranscriptPathForCwd } from "@/engine/session/paths.ts";
import {
  type BackgroundTaskState,
  registerBackgroundTaskProvider,
} from "@/kernel/channels/background-tasks.ts";
import { generateTaskId } from "@/kernel/std/id.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import {
  type AgentRunRoute,
  modelRoute,
  type ProviderId,
  type ProviderModelRoute,
  resolveModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import * as backgroundControllers from "./background-controllers.ts";
import {
  AGENT_ANSWER_WHILE_PARKED_NOTE,
  agentNotificationNote,
  buildAgentSummary,
  buildAgentsStoppedByUserNote,
  buildAgentWaitingSummary,
  buildBashSummary,
  buildCompletionNotification,
  buildComputerUseSummary,
  buildMcpCallSummary,
  buildMonitorSummary,
  type CommandStarter,
  type FailedAgentStop,
  type McpCallFailure,
  outlivedStarterNote,
  type SummaryOptions,
  stopCauseNote,
  type TaskStopCause,
} from "./notification.ts";
import {
  linkTaskOutput,
  resetTaskOutputPathPins,
  resolveTaskLogPath,
  writeTaskOutputIfAbsent,
} from "./output-files.ts";
import { isAnsweredAgent } from "./session-work.ts";

export interface BackgroundTaskAction {
  id: string;
  toolName: string;
  argsLabel: string;
  running: boolean;
  ts: number;
}

export type BackgroundTaskKind = "agent" | "shell" | "mcp" | "computer-use";
const windowRuns = new Map<string, AbortController>();
export type AgentLifecycleMode = "linked" | "detached";
export type TerminalNotificationDestination = "pending" | "parent" | "owner" | "main" | "discarded";

export interface TaskRunRef {
  taskId: string;
  generation: number;
  token: string;
}

export interface BackgroundTask {
  id: string;
  kind: BackgroundTaskKind;
  parentToolCallId: string;
  parentTaskId?: string | undefined;
  spawnDepth?: number | undefined;
  depth?: number | undefined;
  hasLaterSibling?: boolean | undefined;
  transitiveHiddenCount?: number | undefined;
  agentName: string;
  agentId?: string;
  command?: string;
  /** The tool a background MCP call runs; its server is `agentName`. */
  mcpToolName?: string;
  /** The slash command this agent runs, when the user launched it with one rather than a tool call. */
  commandName?: string;
  description?: string;
  prompt?: string;
  /** Atomic provider+model identity when known. */
  route?: ProviderModelRoute;
  windowChecker?: ProviderModelRoute;
  /** Local to this run and provider. Null means standard; absent means unknown. */
  signInId?: string | null | undefined;
  /**
   * Mirrored from `route` for readers that still access independent fields.
   * Prefer `route`; never set these without the matching counterpart.
   */
  provider?: ProviderId;
  model?: string;
  effort?: EffortLevel;
  runGeneration: number;
  runToken: string;
  lifecycleMode: AgentLifecycleMode;
  terminalNotification: TerminalNotificationDestination;
  reparentedGeneration?: number;
  // Where the task's transcript and durable markers live; it never follows the agent into a worktree.
  cwd?: string;
  workingDirectory?: string;
  sessionId?: string;
  status: BackgroundTaskState;
  startedAt: number;
  endedAt?: number;
  /**
   * Set while a running fork has ended its turn but still owns live background
   * work: alive for wake-ups (steer or child notification), no live turn.
   * Readers treat a parked task as not busy and freeze its elapsed here.
   */
  parkedAt?: number;
  /**
   * Set while a parked agent has already answered: its turn ended with no agent
   * or workflow of its own still running, so its owner got the result then.
   * Waking clears it; the next turn that ends answers again.
   */
  answeredAt?: number;
  isBackgrounded: boolean;
  isSidechain?: boolean;
  ownerId?: string;
  forkId?: string;
  backgroundedAt?: number;
  actions: BackgroundTaskAction[];
  assistantText: string;
  shellOutput: string;
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number | null;
  thinkingStartedAt?: number | undefined;
  lastThought?: { durationMs: number; endedAt: number } | undefined;
  streamingOutput?: boolean | undefined;
  retry?: Pick<
    Extract<ForkEvent, { kind: "fork_retry_status" }>,
    "attempt" | "maxAttempts" | "delayMs" | "reason"
  >;
  quota?: Pick<
    Extract<ForkEvent, { kind: "fork_quota_exhausted" }>,
    "provider" | "model" | "resetEpochMs" | "message" | "reason"
  >;
  /** The "Multi-provider" setting the agent's current run started under. */
  multiProvider?: boolean;
  /** The failed provider request that ended the agent's current run, when one did. */
  failure?: RequestFailure;
  exitCode?: number;
  result?: { content: string; isError: boolean };
  /** A command of the main conversation: its completion notice carries its output. */
  mainCommand?: boolean;
  queued?: boolean;
  batchOrder?: { readonly batchId: number; readonly index: number };
  error?: string;
  /** Set on a background MCP call that ended without a result: what went wrong. */
  mcpFailure?: McpCallFailure;
  notified: boolean;
  stoppedByUser?: boolean;
  stopCause?: TaskStopCause;
  /** Set on a command that passed to its agent's caller: the agent that started it. */
  startedBy?: CommandStarter;
  /** Set on a Monitor's shell: its output reaches the model as events, and its end as the end of a watch. */
  monitor?: MonitorEnding;
}

/** How a Monitor's source ended; empty until it does. */
export interface MonitorEnding {
  producedOutput?: boolean;
  /** Lines still waiting for their event when the source ended, told with the ending. */
  lastEvent?: string;
}

type Listener = () => void;
type CompletionListener = (task: BackgroundTask) => void;
/** An answer a parked agent gave: its text, and the key of the notification that carries it. */
export interface ParkedAnswer {
  content: string;
  replayKey: string;
}

type ParkedAnswerListener = (task: BackgroundTask, answer: ParkedAnswer) => void;

const store = new Map<string, BackgroundTask>();
const completedOutputTokens = new Map<string, number>();
const listeners = new Set<Listener>();
const completionListeners = new Set<CompletionListener>();
const parkedAnswerListeners = new Set<ParkedAnswerListener>();

const EMIT_THROTTLE_MS = 250;
let emitTimer: ReturnType<typeof setTimeout> | null = null;
let emitPending = false;
let runTokenCounter = 0;
let answerCounter = 0;

function nextId(): string {
  return generateTaskId("a");
}

function nextRunToken(taskId: string, generation: number): string {
  runTokenCounter = (runTokenCounter + 1) | 0;
  return `${taskId}:${generation}:${runTokenCounter.toString(36)}`;
}

export function taskRunRef(task: BackgroundTask): TaskRunRef {
  return {
    taskId: task.id,
    generation: task.runGeneration,
    token: task.runToken,
  };
}

function taskMatchesRun(task: BackgroundTask | undefined, ref: TaskRunRef): task is BackgroundTask {
  return (
    task !== undefined &&
    task.id === ref.taskId &&
    task.runGeneration === ref.generation &&
    task.runToken === ref.token
  );
}

function armEmitThrottle(): void {
  if (emitTimer !== null) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    if (emitPending) {
      emitPending = false;
      emit();
    }
  }, EMIT_THROTTLE_MS);
  (emitTimer as { unref?: () => void }).unref?.();
}

function emit(): void {
  if (emitTimer !== null) {
    emitPending = true;
    return;
  }
  for (const fn of listeners) fn();
  armEmitThrottle();
}

function emitImmediate(): void {
  emitPending = false;
  for (const fn of listeners) fn();
  armEmitThrottle();
}

function cloneTask(task: BackgroundTask): BackgroundTask {
  return {
    ...task,
    actions: task.actions.map((action) => ({ ...action })),
    ...(task.result !== undefined ? { result: { ...task.result } } : {}),
    ...(task.retry ? { retry: { ...task.retry } } : {}),
    ...(task.quota ? { quota: { ...task.quota } } : {}),
    ...(task.monitor ? { monitor: { ...task.monitor } } : {}),
  };
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function list(): BackgroundTask[] {
  return [...store.values()].sort((a, b) => a.startedAt - b.startedAt).map(cloneTask);
}

export function listRunning(): BackgroundTask[] {
  return list().filter((t) => t.status === "running");
}

export function hasRunningAgentDescendant(taskId: string): boolean {
  const pending = [taskId];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const parentId = pending.pop();
    if (parentId === undefined || seen.has(parentId)) continue;
    seen.add(parentId);
    for (const task of store.values()) {
      if (task.kind !== "agent" || task.parentTaskId !== parentId) continue;
      if (task.status === "running") return true;
      pending.push(task.id);
    }
  }
  return false;
}

export function get(id: string): BackgroundTask | undefined {
  const task = store.get(id);
  return task ? cloneTask(task) : undefined;
}

export function observeTaskForkStatus(
  taskId: string,
  input: { event: ForkEvent; cwd: string; multiProvider?: boolean },
): void {
  const task = store.get(taskId);
  if (!task || task.status !== "running") return;
  if (input.event.kind === "fork_start") task.multiProvider = input.multiProvider === true;
  const moved = task.workingDirectory !== input.cwd;
  task.workingDirectory = input.cwd;
  if (retainTaskForkStatus(task, input.event) || moved) emit();
}

function retainTaskForkStatus(task: BackgroundTask, event: ForkEvent): boolean {
  switch (event.kind) {
    case "fork_start":
      delete task.retry;
      delete task.quota;
      delete task.failure;
      return true;
    case "fork_retry_status":
      task.retry = {
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        reason: event.reason,
      };
      return true;
    case "fork_quota_exhausted":
      task.quota = {
        provider: event.provider,
        model: event.model,
        resetEpochMs: event.resetEpochMs,
        message: event.message,
        ...(event.reason ? { reason: event.reason } : {}),
      };
      delete task.retry;
      return true;
    case "fork_complete":
      if (event.failure !== undefined) task.failure = event.failure;
      if (!task.retry) return false;
      delete task.retry;
      return true;
    case "fork_thinking_delta":
    case "fork_text_delta":
    case "fork_tool_dispatch_start":
      if (!task.retry) return false;
      delete task.retry;
      return true;
    default:
      return false;
  }
}

function applyRouteFields(target: BackgroundTask, route: AgentRunRoute): void {
  target.route = modelRoute(route.provider, route.model);
  target.provider = route.provider;
  target.model = route.model;
  if (route.signInId === undefined) delete target.signInId;
  else target.signInId = route.signInId;
}

export function agentTaskRoute(
  task: Pick<BackgroundTask, "route" | "provider" | "model" | "signInId"> | undefined,
): AgentRunRoute | undefined {
  if (!task) return undefined;
  const route = resolveModelRoute(task);
  return route ? { ...route, signInId: task.signInId } : undefined;
}

export function agentRouteForRun(run: TaskRunRef | undefined): AgentRunRoute | undefined {
  if (!run) return undefined;
  const task = store.get(run.taskId);
  return taskMatchesRun(task, run) ? agentTaskRoute(task) : undefined;
}

export function startTask(input: {
  parentToolCallId: string;
  parentTaskId?: string | undefined;
  spawnDepth?: number | undefined;
  agentName: string;
  agentId?: string;
  commandName?: string;
  description?: string;
  prompt?: string;
  route?: ProviderModelRoute;
  signInId?: string | null | undefined;
  provider?: ProviderId;
  model?: string;
  cwd?: string;
  sessionId?: string;
  kind?: BackgroundTaskKind;
  isBackgrounded?: boolean;
  ownerId?: string;
  lifecycleMode?: AgentLifecycleMode;
}): BackgroundTask {
  const id = nextId();
  const runGeneration = 0;
  const route = resolveModelRoute(input);
  const task: BackgroundTask = {
    id,
    kind: input.kind ?? "agent",
    parentToolCallId: input.parentToolCallId,
    parentTaskId: input.parentTaskId,
    spawnDepth: input.spawnDepth,
    agentName: input.agentName,
    ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
    ...(input.commandName !== undefined ? { commandName: input.commandName } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    runGeneration,
    runToken: nextRunToken(id, runGeneration),
    lifecycleMode: input.lifecycleMode ?? (input.isBackgrounded ? "detached" : "linked"),
    terminalNotification: "pending",
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    status: "running",
    startedAt: Date.now(),
    isBackgrounded: input.isBackgrounded ?? false,
    ...(input.isBackgrounded ? { backgroundedAt: Date.now() } : {}),
    actions: [],
    assistantText: "",
    shellOutput: "",
    inputTokens: 0,
    outputTokens: 0,
    notified: false,
  };
  if (route) applyRouteFields(task, { ...route, signInId: input.signInId });
  store.set(id, task);
  emit();
  return task;
}

export function startShellTask(input: {
  shellId: string;
  command: string;
  displayCommand?: string;
  parentToolCallId: string;
  isSidechain?: boolean;
  ownerId?: string;
  sessionId?: string;
  // Mid-run promotion (ctrl+b / auto-background) hands over a shell that has
  // already been running; the task must keep the original spawn time or the
  // elapsed display restarts from zero at the moment of promotion.
  startedAt?: number;
  isMonitor?: boolean;
  mainCommand?: boolean;
  queued?: boolean;
  batchOrder?: { readonly batchId: number; readonly index: number };
}): BackgroundTask {
  const task: BackgroundTask = {
    id: input.shellId,
    kind: "shell",
    parentToolCallId: input.parentToolCallId,
    agentName: input.isMonitor ? "Monitor" : "Bash",
    command: input.command,
    description: input.displayCommand ?? input.command,
    runGeneration: 0,
    runToken: nextRunToken(input.shellId, 0),
    lifecycleMode: "detached",
    terminalNotification: "pending",
    status: "running",
    startedAt: input.startedAt ?? Date.now(),
    isBackgrounded: true,
    ...(input.isSidechain ? { isSidechain: true } : {}),
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    ...(input.mainCommand ? { mainCommand: true } : {}),
    ...(input.queued ? { queued: true } : {}),
    ...(input.batchOrder ? { batchOrder: input.batchOrder } : {}),
    backgroundedAt: Date.now(),
    actions: [],
    assistantText: "",
    shellOutput: "",
    inputTokens: 0,
    outputTokens: 0,
    notified: false,
    ...(input.isMonitor ? { monitor: {} } : {}),
  };
  store.set(task.id, task);
  emit();
  return task;
}

export function setShellTaskStarted(shellId: string, startedAt: number): void {
  const task = store.get(shellId);
  if (!task || task.kind !== "shell" || task.status !== "running") return;
  task.startedAt = startedAt;
  delete task.queued;
  emit();
}

export function startWindowTask(input: {
  sessionId: string;
  parentToolCallId: string;
  controller: AbortController;
  executor: ProviderModelRoute;
  checker?: ProviderModelRoute | undefined;
  description: string;
}): TaskRunRef {
  const id = `cu_${generateTaskId("t")}`;
  const startedAt = Date.now();
  const task: BackgroundTask = {
    id,
    kind: "computer-use",
    parentToolCallId: input.parentToolCallId,
    agentName: "Computer Use",
    provider: input.executor.provider,
    model: input.executor.model,
    route: input.executor,
    ...(input.checker && { windowChecker: input.checker }),
    sessionId: input.sessionId,
    description: input.description,
    runGeneration: 0,
    runToken: nextRunToken(id, 0),
    lifecycleMode: "detached",
    terminalNotification: "pending",
    status: "running",
    startedAt,
    isBackgrounded: true,
    backgroundedAt: startedAt,
    actions: [],
    assistantText: "",
    shellOutput: "",
    inputTokens: 0,
    outputTokens: 0,
    notified: false,
  };
  windowRuns.set(id, input.controller);
  store.set(id, task);
  emit();
  return taskRunRef(task);
}

export function updateWindowTask(ref: TaskRunRef, description: string) {
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref) || task.kind !== "computer-use" || task.status !== "running")
    return;
  task.description = description;
  emit();
}

/**
 * A running MCP tool call handed to the background: it keeps its own start
 * time and is described as "<server> - <tool>" wherever tasks are listed.
 */
export function startMcpTask(input: {
  serverName: string;
  toolName: string;
  parentToolCallId: string;
  startedAt: number;
  ownerId?: string | undefined;
  sessionId?: string | undefined;
}): BackgroundTask {
  const id = generateTaskId("m");
  const task: BackgroundTask = {
    id,
    kind: "mcp",
    parentToolCallId: input.parentToolCallId,
    agentName: input.serverName,
    mcpToolName: input.toolName,
    description: mcpCallDescription(input.serverName, input.toolName),
    runGeneration: 0,
    runToken: nextRunToken(id, 0),
    lifecycleMode: "detached",
    terminalNotification: "pending",
    status: "running",
    startedAt: input.startedAt,
    isBackgrounded: true,
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    backgroundedAt: Date.now(),
    actions: [],
    assistantText: "",
    shellOutput: "",
    inputTokens: 0,
    outputTokens: 0,
    notified: false,
  };
  store.set(task.id, task);
  emit();
  return task;
}

export function mcpCallDescription(serverName: string, toolName: string): string {
  return `${serverName} - ${toolName}`;
}

export function markTaskNotifiedForRun(ref: TaskRunRef): boolean {
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref) || task.notified) return false;
  task.notified = true;
  return true;
}

export function markTaskNotified(taskId: string): boolean {
  const task = store.get(taskId);
  return task === undefined ? false : markTaskNotifiedForRun(taskRunRef(task));
}

export const SHELL_OUTPUT_TAIL_CAP = 200_000;

export function appendShellOutput(taskId: string, text: string): void {
  if (!text) return;
  const task = store.get(taskId);
  if (!task) return;
  task.shellOutput += text;
  if (task.shellOutput.length > SHELL_OUTPUT_TAIL_CAP) {
    task.shellOutput = task.shellOutput.slice(-SHELL_OUTPUT_TAIL_CAP);
  }
  emit();
}

export interface TaskUsageDelta {
  inputTokens: number;
  outputTokens: number;
  contextTokens?: number | null;
  cacheCreationInputTokens?: number | undefined;
  cacheReadInputTokens?: number | undefined;
}

// The input term is the FULL context size — input_tokens plus cache writes plus
// cache reads — kept at its latest value (input_tokens is cumulative-per-turn in
// the API, so the newest reading already covers prior context). Excluding cache
// made the counter swing with the provider's implicit cache: ~200k on a cache miss
// (whole prompt uncached) then ~10k once it warmed (delta only, the rest reported
// as cache_read), instead of tracking the stable context size.
function contextInputTokens(usage: TaskUsageDelta): number {
  return (
    usage.inputTokens + (usage.cacheCreationInputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0)
  );
}

export function addUsage(taskId: string, usage: TaskUsageDelta): void {
  const task = store.get(taskId);
  if (!task) return;
  if (usage.contextTokens !== undefined) task.contextTokens = usage.contextTokens;
  const contextInput = contextInputTokens(usage);
  if (contextInput > 0) task.inputTokens = contextInput;
  // Since turn is complete, outputTokens is turn-cumulative. Add to completed base.
  const baseOutput = completedOutputTokens.get(taskId) ?? 0;
  const newBase = baseOutput + usage.outputTokens;
  completedOutputTokens.set(taskId, newBase);
  task.outputTokens = newBase;
  emit();
}

export function setUsageSnapshot(taskId: string, usage: TaskUsageDelta): void {
  const task = store.get(taskId);
  if (!task) return;
  if (usage.contextTokens !== undefined) task.contextTokens = usage.contextTokens;
  const contextInput = contextInputTokens(usage);
  if (contextInput > 0) task.inputTokens = contextInput;
  // Update task.outputTokens to the base of prior completed turns plus current turn's snapshot.
  const baseOutput = completedOutputTokens.get(taskId) ?? 0;
  task.outputTokens = baseOutput + usage.outputTokens;
  emit();
}

/** Replace the route and its sign-in together, including on same-model account changes. */
export function setRoute(taskId: string, route: AgentRunRoute, effort?: EffortLevel): void {
  const task = store.get(taskId);
  if (!task || task.status !== "running") return;
  if (
    task.route?.provider === route.provider &&
    task.route.model === route.model &&
    task.signInId === route.signInId &&
    (effort === undefined || task.effort === effort)
  )
    return;
  applyRouteFields(task, route);
  if (effort !== undefined) task.effort = effort;
  emitImmediate();
}

const TASK_THOUGHT_MIN_MS = 2_000;

function clearTaskStreamState(task: BackgroundTask): void {
  delete task.thinkingStartedAt;
  delete task.lastThought;
  delete task.streamingOutput;
}

export function setTaskThinking(taskId: string, thinking: boolean, now = Date.now()): void {
  const task = store.get(taskId);
  if (!task || task.status !== "running") return;
  if (thinking) {
    if (task.thinkingStartedAt !== undefined && task.streamingOutput !== true) return;
    task.thinkingStartedAt ??= now;
    task.streamingOutput = false;
    delete task.lastThought;
    emit();
    return;
  }
  if (task.thinkingStartedAt === undefined) return;
  const durationMs = Math.max(0, now - task.thinkingStartedAt);
  delete task.thinkingStartedAt;
  if (durationMs >= TASK_THOUGHT_MIN_MS) task.lastThought = { durationMs, endedAt: now };
  emit();
}

export function setTaskStreamingOutput(taskId: string, streaming: boolean, now = Date.now()): void {
  const task = store.get(taskId);
  if (!task || task.status !== "running") return;
  let changed = false;
  if (task.thinkingStartedAt !== undefined) {
    const durationMs = Math.max(0, now - task.thinkingStartedAt);
    delete task.thinkingStartedAt;
    if (durationMs >= TASK_THOUGHT_MIN_MS) task.lastThought = { durationMs, endedAt: now };
    changed = true;
  }
  if (task.streamingOutput !== streaming) {
    task.streamingOutput = streaming;
    changed = true;
  }
  if (changed) emit();
}

/** Marks a running fork parked on owned work, or live again on wake. */
export function setTaskParked(taskId: string, parked: boolean): void {
  const task = store.get(taskId);
  if (!task || task.status !== "running") return;
  if (parked === (task.parkedAt !== undefined)) return;
  if (parked) {
    task.parkedAt = Date.now();
    clearTaskStreamState(task);
  } else {
    delete task.parkedAt;
    delete task.answeredAt;
  }
  emit();
}

// An agent run nobody waits on: started in the background or moved there since.
function isBackgroundAgent(task: BackgroundTask): boolean {
  return task.kind === "agent" && task.isBackgrounded && task.lifecycleMode === "detached";
}

export function runsAsBackgroundAgent(taskId: string): boolean {
  const task = store.get(taskId);
  return task !== undefined && isBackgroundAgent(task);
}

/**
 * Hands the owner a parked agent's answer without ending its run. The agent's
 * turn is over and only work that cannot change that answer still runs (its own
 * background commands, or agents of its own that already answered), so the
 * owner gets the result now. The run stays parked: that work finishing, or a
 * message, wakes it for another turn, which answers again. A linked run answers
 * through its tool result, so only a backgrounded run answers here.
 */
export function answerParkedTask(taskId: string, content: string): boolean {
  const task = store.get(taskId);
  if (
    task === undefined ||
    !isBackgroundAgent(task) ||
    task.status !== "running" ||
    task.parkedAt === undefined ||
    task.answeredAt !== undefined
  ) {
    return false;
  }
  task.answeredAt = Date.now();
  const description = task.description ?? task.agentName;
  const summary = buildAgentWaitingSummary(description);
  const text = buildCompletionNotification({
    taskId: task.id,
    toolUseId: task.parentToolCallId,
    outputFile: resolveTaskLogPath(task.id),
    status: "completed",
    summary,
    note: AGENT_ANSWER_WHILE_PARKED_NOTE,
    ...(content.length > 0 ? { result: content } : {}),
    usage: {
      totalTokens: task.inputTokens + task.outputTokens,
      toolUses: task.actions.length,
      durationMs: Math.max(0, task.answeredAt - task.startedAt),
    },
  });
  // Each answer is its own notification: a later one never replaces an earlier
  // one still waiting, and the run's final notification keeps its own key.
  const replayKey = `${taskNotificationReplayKey(task)}:answer:${++answerCounter}`;
  const agentRun = agentTaskRoute(task);
  emitQueue.emitForCompletion({
    class: "deferred_output",
    ownerId: task.ownerId,
    sessionId: task.sessionId,
    isSubagentOwned: task.ownerId !== undefined,
    payload: { kind: "task_notification_xml", text, summary, ...(agentRun ? { agentRun } : {}) },
    replayKey,
  });
  emit();
  const snapshot = cloneTask(task);
  for (const fn of parkedAnswerListeners) fn(snapshot, { content, replayKey });
  return true;
}

/**
 * @deprecated Prefer `setRoute`. Still dual-writes the atomic route when both
 * halves are known so callers that only learn the model id mid-stream keep working.
 */
export function setModel(
  taskId: string,
  model: string,
  effort?: EffortLevel,
  provider?: ProviderId,
): void {
  const task = store.get(taskId);
  if (!task) return;
  if (provider !== undefined) {
    applyRouteFields(task, modelRoute(provider, model));
  } else {
    task.model = model;
    if (task.provider !== undefined) {
      applyRouteFields(task, modelRoute(task.provider, model));
    }
  }
  if (effort !== undefined) task.effort = effort;
  emit();
}

export function setForkId(taskId: string, forkId: string): void {
  const task = store.get(taskId);
  if (!task || task.forkId !== undefined) return;
  task.forkId = forkId;
  linkAgentTaskOutput(task);
  emit();
}

function linkAgentTaskOutput(task: BackgroundTask): void {
  if (task.kind !== "agent") return;
  if (!task.cwd || !task.sessionId || !task.forkId) return;
  const transcriptPath = agentTranscriptPathForCwd(task.cwd, task.sessionId, task.forkId);
  void linkTaskOutput(task.id, transcriptPath).catch(() => {});
}

export function markBackgrounded(taskId: string): void {
  const task = store.get(taskId);
  if (!task) return;
  let changed = false;
  if (!task.isBackgrounded) {
    task.isBackgrounded = true;
    task.backgroundedAt = Date.now();
    changed = true;
  }
  if (task.kind === "agent" && task.lifecycleMode !== "detached") {
    task.lifecycleMode = "detached";
    changed = true;
  }
  if (changed) emit();
}

export function setTaskOwnerForRun(ref: TaskRunRef, ownerId: string | undefined): boolean {
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref)) return false;
  if (ownerId === undefined) delete task.ownerId;
  else task.ownerId = ownerId;
  emit();
  return true;
}

export function setTaskOwner(taskId: string, ownerId: string | undefined): void {
  const task = store.get(taskId);
  if (task !== undefined) setTaskOwnerForRun(taskRunRef(task), ownerId);
}

/**
 * Moves a running command from the agent that started it to `ownerId`, the main
 * conversation when undefined, which is told when it ends. The first agent stays
 * on record as its starter however many callers it passes through.
 */
export function passCommandToOwner(
  taskId: string,
  ownerId: string | undefined,
  startedBy: CommandStarter,
): void {
  const task = store.get(taskId);
  if (task?.kind !== "shell" || task.status !== "running") return;
  task.startedBy ??= startedBy;
  if (ownerId === undefined) delete task.isSidechain;
  setTaskOwner(taskId, ownerId);
}

function taskNotificationReplayKey(task: BackgroundTask): string {
  return `bg:${task.id}:${task.runGeneration}`;
}

export function markOwnerNotificationsConsumed(
  ownerId: string,
  replayKeys: readonly string[],
): void {
  const consumed = new Set(replayKeys);
  let changed = false;
  for (const task of store.values()) {
    if (
      task.ownerId !== ownerId ||
      task.terminalNotification !== "owner" ||
      !consumed.has(taskNotificationReplayKey(task))
    ) {
      continue;
    }
    task.terminalNotification = "parent";
    changed = true;
  }
  if (changed) emit();
}

export function markOwnerNotificationsPromoted(
  ownerId: string,
  replayKeys: readonly string[],
): void {
  const promoted = new Set(replayKeys);
  let changed = false;
  for (const task of store.values()) {
    if (
      task.ownerId !== ownerId ||
      task.terminalNotification !== "owner" ||
      !promoted.has(taskNotificationReplayKey(task))
    ) {
      continue;
    }
    task.terminalNotification = "main";
    changed = true;
  }
  if (changed) emit();
}

export function detachTaskForRun(ref: TaskRunRef): boolean {
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref) || task.kind !== "agent") return false;
  if (task.lifecycleMode === "detached") return true;
  task.lifecycleMode = "detached";
  task.isBackgrounded = true;
  task.backgroundedAt ??= Date.now();
  emit();
  return true;
}

export function listBackgrounded(): BackgroundTask[] {
  return list().filter((t) => t.isBackgrounded);
}

export function appendAction(taskId: string, action: BackgroundTaskAction): void {
  const task = store.get(taskId);
  if (!task) return;
  task.actions.push(action);
  emit();
}

export function appendAssistantText(taskId: string, text: string): void {
  const task = store.get(taskId);
  if (!task || text.length === 0) return;
  task.assistantText += text;
  emit();
}

export function discardAssistantText(taskId: string, chars: number): void {
  // fork_stream_reset: trim the voided attempt's tail so a still-running
  // task's text never carries the voided attempt twice.
  const task = store.get(taskId);
  if (!task || chars <= 0) return;
  task.assistantText = task.assistantText.slice(0, Math.max(0, task.assistantText.length - chars));
  emit();
}

export function completeAction(taskId: string, actionId: string): void {
  endRunningAction(taskId, actionId, false);
}

export function failAction(taskId: string, actionId: string): void {
  endRunningAction(taskId, actionId, true);
}

function endRunningAction(taskId: string, actionId: string, isError: boolean): void {
  const task = store.get(taskId);
  if (!task) return;
  for (let i = task.actions.length - 1; i >= 0; i--) {
    const action = task.actions[i];
    if (action && action.id === actionId && action.running) {
      action.running = false;
      if (isError) action.argsLabel = `${action.argsLabel} ⚠`;
      break;
    }
  }
  emit();
}

const EVICT_DELAY_MS = 30_000;
let evictDelayMs = EVICT_DELAY_MS;
const evictionHolds = new Map<string, number>();
const pendingEvictions = new Map<string, TaskRunRef>();
const evictionTimers = new Map<
  string,
  { timer: ReturnType<typeof setTimeout>; generation: number; token: string }
>();

export function setEvictionDelayForTests(ms: number): void {
  evictDelayMs = ms;
}

export function resetEmitThrottleForTests(): void {
  if (emitTimer !== null) clearTimeout(emitTimer);
  emitTimer = null;
  emitPending = false;
}

export function holdTaskEviction(taskId: string): () => void {
  evictionHolds.set(taskId, (evictionHolds.get(taskId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (evictionHolds.get(taskId) ?? 1) - 1;
    if (n > 0) {
      evictionHolds.set(taskId, n);
      return;
    }
    evictionHolds.delete(taskId);
    const pending = pendingEvictions.get(taskId);
    if (pending !== undefined) evictTaskForRun(pending);
  };
}

function evictTaskForRun(ref: TaskRunRef): void {
  const pending = pendingEvictions.get(ref.taskId);
  if (pending !== undefined && pending.token === ref.token) pendingEvictions.delete(ref.taskId);
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref)) return;
  if (task.status === "running") return;
  if (evictionHolds.has(ref.taskId)) {
    pendingEvictions.set(ref.taskId, ref);
    return;
  }
  store.delete(ref.taskId);
  completedOutputTokens.delete(ref.taskId);
  emit();
  // Eviction releases in-memory state ONLY. The on-disk .log must survive: the
  // completion notification advertises its path and the model may Read it
  // minutes later. The session tmp dir is removed on process exit.
}

function scheduleEviction(ref: TaskRunRef): void {
  const existing = evictionTimers.get(ref.taskId);
  if (existing !== undefined) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    const current = evictionTimers.get(ref.taskId);
    if (current?.token !== ref.token || current.generation !== ref.generation) return;
    evictionTimers.delete(ref.taskId);
    evictTaskForRun(ref);
  }, evictDelayMs);
  evictionTimers.set(ref.taskId, { timer, generation: ref.generation, token: ref.token });
  (timer as { unref?: () => void }).unref?.();
}

// Puts a finished task back into `running` for an agent-view resume. Its
// pending eviction is cancelled; `notified` resets for the resumed completion.
function prepareTaskForResume(task: BackgroundTask, route?: AgentRunRoute): void {
  if (route) applyRouteFields(task, route);
  else delete task.signInId;
  task.status = "running";
  task.runGeneration += 1;
  task.runToken = nextRunToken(task.id, task.runGeneration);
  task.lifecycleMode = "detached";
  task.terminalNotification = "pending";
  // A run whose parent is no longer running has no live row to sit under: it
  // shows as a reparented row of main's strip, where it can be seen and stopped.
  // Who receives its notifications is settled by the resume, not by this row.
  const parent = task.parentTaskId === undefined ? undefined : store.get(task.parentTaskId);
  if (task.parentTaskId !== undefined && parent?.status !== "running") {
    task.reparentedGeneration = task.runGeneration;
  } else {
    delete task.reparentedGeneration;
  }
  task.startedAt = Date.now();
  delete task.endedAt;
  delete task.parkedAt;
  delete task.answeredAt;
  delete task.exitCode;
  delete task.stoppedByUser;
  delete task.stopCause;
  delete task.result;
  delete task.error;
  delete task.failure;
  delete task.multiProvider;
  clearTaskStreamState(task);
  // The resumed run streams fresh output; stale text from the previous run
  // must not prefix the new deltas.
  task.assistantText = "";
  task.notified = false;
}

export function reopenTask(taskId: string, route?: AgentRunRoute): BackgroundTask | undefined {
  const task = store.get(taskId);
  if (!task || task.kind === "computer-use" || task.status === "running") return undefined;
  prepareTaskForResume(task, route);
  pendingEvictions.delete(taskId);
  const timer = evictionTimers.get(taskId);
  if (timer !== undefined) {
    clearTimeout(timer.timer);
    evictionTimers.delete(taskId);
  }
  emit();
  return cloneTask(task);
}

export function restoreTaskForResume(
  snapshot: BackgroundTask,
  route?: AgentRunRoute,
): BackgroundTask | undefined {
  if (snapshot.kind === "computer-use" || store.has(snapshot.id) || snapshot.status === "running")
    return undefined;
  const restored = cloneTask(snapshot);
  prepareTaskForResume(restored, route);
  pendingEvictions.delete(restored.id);
  const timer = evictionTimers.get(restored.id);
  if (timer !== undefined) {
    clearTimeout(timer.timer);
    evictionTimers.delete(restored.id);
  }
  store.set(restored.id, restored);
  linkAgentTaskOutput(restored);
  emit();
  return cloneTask(restored);
}

export interface TaskCompletion {
  content: string;
  isError: boolean;
  mcpFailure?: McpCallFailure;
  error?: string;
  killed?: boolean;
  exitCode?: number;
  userInitiated?: boolean;
  stopCause?: TaskStopCause;
  monitorEnding?: MonitorEnding;
}

export interface CancelTaskTreeOptions {
  reason: string;
  userInitiated?: boolean;
  stopCause?: TaskStopCause;
  includeDetached?: boolean;
  suppressRootNotification?: boolean;
}

export function completeTaskForRun(ref: TaskRunRef, result: TaskCompletion): boolean {
  if (result.killed === true) {
    return cancelTaskTree(ref, {
      reason: result.content,
      ...(result.userInitiated === true ? { userInitiated: true } : {}),
      ...(result.stopCause !== undefined ? { stopCause: result.stopCause } : {}),
    });
  }
  return finishTaskForRun(ref, result);
}

export function completeTask(taskId: string, result: TaskCompletion): void {
  const task = store.get(taskId);
  if (task !== undefined) completeTaskForRun(taskRunRef(task), result);
}

/**
 * User-initiated kill from a UI surface. A user kill always takes the whole
 * descendant tree with it — detached (backgrounded) children included — and
 * can stop a parked root; children are silenced, the root notifies as killed
 * by user unless it had already answered.
 */
export function stopTaskForUser(task: BackgroundTask): boolean {
  const live = store.get(task.id) ?? task;
  return cancelTaskTree(taskRunRef(task), {
    reason: "Killed by user",
    userInitiated: true,
    includeDetached: true,
    // Its owner already holds its answer, and the work it waited on goes with it.
    ...(isAnsweredAgent(live) ? { suppressRootNotification: true } : {}),
  });
}

/**
 * The user stops every agent still alive at once, those that answered and wait on
 * commands of their own included. No agent's own stop notifies; one note naming
 * them all reaches the main conversation with its next message, without waking it.
 * False when no agent was alive.
 */
export function stopAllAgentsForUser(): boolean {
  const targets = [...store.values()].filter(
    (task) => task.kind === "agent" && task.status === "running",
  );
  if (targets.length === 0) return false;
  const descriptions = targets.map((task) => task.description ?? task.agentName);
  for (const task of targets) {
    cancelTaskTree(taskRunRef(task), {
      reason: "Killed by user",
      userInitiated: true,
      includeDetached: true,
      suppressRootNotification: true,
    });
  }
  const note = buildAgentsStoppedByUserNote(descriptions);
  emitQueue.emitForCompletion({
    class: "deferred_output",
    ownerId: undefined,
    isSubagentOwned: false,
    payload: { kind: "task_notification_xml", text: note, summary: note },
    autoTurn: false,
  });
  return true;
}

function finishTaskForRun(
  ref: TaskRunRef,
  result: TaskCompletion,
  terminalNotification?: TerminalNotificationDestination,
  allowTerminal = false,
): boolean {
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref) || (!allowTerminal && task.status !== "running")) return false;
  if (allowTerminal && task.status === "killed") return false;
  if (task.kind === "computer-use") {
    if (task.status !== "running") return false;
    windowRuns.get(task.id)?.abort();
    windowRuns.delete(task.id);
  }

  // An agent that ends on the answer its owner already has tells it nothing more.
  const endsOnGivenAnswer = isAnsweredAgent(task) && !result.killed && !result.isError;

  task.status = result.killed ? "killed" : result.isError ? "error" : "completed";
  task.endedAt = Date.now();
  delete task.parkedAt;
  delete task.answeredAt;
  clearTaskStreamState(task);
  if (result.exitCode !== undefined) task.exitCode = result.exitCode;
  if (result.userInitiated === true) task.stoppedByUser = true;
  if (result.stopCause !== undefined) task.stopCause = result.stopCause;
  task.result = { content: result.content, isError: result.isError };
  if (result.isError) task.error = result.error ?? result.content;
  else delete task.error;
  if (result.mcpFailure !== undefined) task.mcpFailure = result.mcpFailure;
  if (task.monitor !== undefined && result.monitorEnding !== undefined) {
    task.monitor = { ...result.monitorEnding };
  }

  if (terminalNotification !== undefined || endsOnGivenAnswer) {
    task.terminalNotification = terminalNotification ?? "discarded";
    task.notified = true;
  } else if (task.kind === "agent" && task.lifecycleMode === "linked") {
    // Foreground results are returned through the Agent tool result boundary.
    // They never also become asynchronous owner/main notifications.
    task.terminalNotification = "parent";
    task.notified = true;
  } else if (task.isBackgrounded) {
    routeBackgroundedNotification(ref);
  }

  emit();
  const snapshot = cloneTask(task);
  for (const fn of completionListeners) fn(snapshot);
  scheduleEviction(ref);
  return true;
}

export function taskFinalStatus(status: string): "completed" | "failed" | "killed" {
  if (status === "killed") return "killed";
  if (status === "error" || status === "failed") return "failed";
  return "completed";
}

/** What the agent produced: its final answer, or the partial one a kill cut short. */
function agentResultText(
  task: BackgroundTask,
  status: "completed" | "failed" | "killed",
): string | undefined {
  if (status === "completed") return task.result?.content;
  // A killed run's result.content is the cancellation reason rather than output.
  // What it had streamed before stopping is the only answer it produced, and a
  // reader deciding what to do next is better served by it than by nothing.
  if (status === "killed") return task.assistantText;
  return undefined;
}

// The route-switch prompt's reach, judged for whoever gets this notice: a print run
// has nobody to answer it; outside the terminal only the main conversation is known
// to reach the user, since a parent agent's own prompt reach is not on its task.
function routeSwitchApprovable(task: BackgroundTask): boolean {
  const runtime = getRuntimeKind();
  if (runtime === "print") return false;
  return runtime === "interactive" || task.ownerId === undefined;
}

function failedAgentStop(
  task: BackgroundTask,
  status: "completed" | "failed" | "killed",
): FailedAgentStop | undefined {
  if (status !== "failed" || task.failure === undefined) return undefined;
  const anyRoute = task.multiProvider === true && routeSwitchApprovable(task);
  return {
    failure: task.failure,
    route: anyRoute ? "any_route" : "own_route",
    resetEpochMs: task.quota?.resetEpochMs ?? null,
  };
}

function notificationNote(
  task: BackgroundTask,
  status: "completed" | "failed" | "killed",
  stopCause: TaskStopCause | undefined,
): string | undefined {
  if (task.kind === "agent") return agentNotificationNote(failedAgentStop(task, status));
  const notes = [
    stopCause === undefined ? undefined : stopCauseNote(stopCause),
    task.startedBy === undefined ? undefined : outlivedStarterNote(task.startedBy),
  ].filter((note) => note !== undefined);
  return notes.length > 0 ? notes.join(" ") : undefined;
}

function completionSummary(
  task: BackgroundTask,
  description: string,
  status: "completed" | "failed" | "killed",
  options: SummaryOptions,
): string {
  if (task.kind === "computer-use")
    return buildComputerUseSummary(status, windowFailureFromContent(task.result?.content));
  if (task.kind === "agent") return buildAgentSummary(description, status, options);
  if (task.kind === "mcp") return buildMcpCallSummary(description, status, options);
  if (task.monitor !== undefined) {
    return buildMonitorSummary(description, status, {
      ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
      producedOutput: task.monitor.producedOutput === true,
    });
  }
  return buildBashSummary(description, status, options);
}

function routeBackgroundedNotification(ref: TaskRunRef): void {
  const task = store.get(ref.taskId);
  if (!taskMatchesRun(task, ref) || task.notified) return;
  const status = taskFinalStatus(task.status);
  const description = task.description ?? task.agentName;
  const isAgent = task.kind === "agent";
  const failureError = status === "failed" ? task.error : undefined;
  const byUser = status === "killed" && task.stoppedByUser === true;
  const stopCause = status === "killed" ? task.stopCause : undefined;
  const summary = completionSummary(task, description, status, {
    ...(failureError !== undefined ? { error: failureError } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.mcpFailure !== undefined ? { mcpFailure: task.mcpFailure } : {}),
    byUser,
    ...(stopCause !== undefined ? { stopCause } : {}),
  });
  const note = notificationNote(task, status, stopCause);
  const taskResult =
    task.mainCommand === true
      ? task.result?.content
      : isAgent || task.kind === "mcp" || task.kind === "computer-use"
        ? agentResultText(task, status)
        : undefined;
  const agentUsage =
    isAgent && task.endedAt !== undefined
      ? {
          totalTokens: task.inputTokens + task.outputTokens,
          toolUses: task.actions.length,
          durationMs: Math.max(0, task.endedAt - task.startedAt),
        }
      : undefined;
  const notificationText = buildCompletionNotification({
    taskId: task.id,
    toolUseId: task.parentToolCallId,
    ...(task.kind !== "computer-use" && { outputFile: resolveTaskLogPath(task.id) }),
    status,
    summary,
    ...(task.kind !== "shell" && failureError !== undefined ? { error: failureError } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(taskResult !== undefined && taskResult.length > 0 ? { result: taskResult } : {}),
    ...(agentUsage !== undefined ? { usage: agentUsage } : {}),
    ...(task.monitor?.lastEvent !== undefined ? { event: task.monitor.lastEvent } : {}),
  });
  const agentRun = isAgent ? agentTaskRoute(task) : undefined;
  const notificationId = emitQueue.emitForCompletion({
    class: "deferred_output",
    ownerId: task.ownerId,
    sessionId: task.sessionId,
    isSubagentOwned: task.ownerId !== undefined,
    payload: {
      kind: "task_notification_xml",
      text: notificationText,
      summary,
      ...(agentRun ? { agentRun } : {}),
    },
    replayKey: taskNotificationReplayKey(task),
    ...(task.batchOrder ? { batchOrder: task.batchOrder } : {}),
  });
  task.notified = true;
  const queued = emitQueue.peek().find((item) => item.id === notificationId);
  task.terminalNotification = queued?.target === "inventory" ? "owner" : "main";
  if (task.kind !== "computer-use")
    void writeTaskOutputIfAbsent(task.id, task.result?.content ?? "").catch(() => {});
}

function reparentDetachedRun(ref: TaskRunRef): boolean {
  const task = store.get(ref.taskId);
  if (
    !taskMatchesRun(task, ref) ||
    task.lifecycleMode !== "detached" ||
    task.status !== "running" ||
    task.reparentedGeneration === ref.generation
  ) {
    return false;
  }
  task.reparentedGeneration = ref.generation;
  delete task.ownerId;
  const replayKey = `bg:${ref.taskId}:${ref.generation}`;
  const reparented = emitQueue.reparent((item) => item.replayKey === replayKey, undefined);
  if (task.terminalNotification === "owner") {
    if (reparented === 0) {
      task.notified = false;
      routeBackgroundedNotification(ref);
    } else {
      task.terminalNotification = "main";
    }
  }
  emit();
  return true;
}

export function cancelTaskTree(ref: TaskRunRef, options: CancelTaskTreeOptions): boolean {
  const root = store.get(ref.taskId);
  if (!taskMatchesRun(root, ref)) return false;
  const visited = new Set<string>();
  let changed = false;

  const visit = (taskRef: TaskRunRef, isRoot: boolean, forceDetached: boolean): void => {
    const task = store.get(taskRef.taskId);
    if (!taskMatchesRun(task, taskRef) || visited.has(task.id)) return;
    visited.add(task.id);
    const wasParked = task.status === "completed" && hasRunningAgentDescendant(task.id);

    for (const child of store.values()) {
      if (child.kind !== "agent" || child.parentTaskId !== task.id) continue;
      const childRef = taskRunRef(child);
      if (!forceDetached && child.lifecycleMode === "detached") {
        changed = reparentDetachedRun(childRef) || changed;
        continue;
      }
      visit(childRef, false, forceDetached);
    }

    const canStop =
      task.status === "running" || (options.includeDetached === true && (isRoot || wasParked));
    if (!canStop) return;
    const suppress =
      !isRoot || options.suppressRootNotification === true || task.lifecycleMode === "linked";
    if (suppress) {
      emitQueue.cancel(
        (item) => item.replayKey === `bg:${task.id}:${task.runGeneration}`,
        "ancestor-cancelled",
      );
    }
    const stopped = finishTaskForRun(
      taskRef,
      {
        content: options.reason,
        isError: false,
        killed: true,
        ...(options.userInitiated === true ? { userInitiated: true } : {}),
        ...(options.stopCause !== undefined ? { stopCause: options.stopCause } : {}),
      },
      suppress ? "discarded" : undefined,
      options.includeDetached === true,
    );
    if (!stopped) return;
    changed = true;
    const controller = backgroundControllers.get(task.parentToolCallId);
    if (controller?.taskId === task.id) {
      controller.abort?.();
      backgroundControllers.unregister(task.parentToolCallId, controller);
    }
  };

  visit(ref, true, options.includeDetached === true);
  return changed;
}

export function subscribeCompletion(fn: CompletionListener): () => void {
  completionListeners.add(fn);
  return () => {
    completionListeners.delete(fn);
  };
}

/**
 * Called each time a parked agent hands its owner an answer. The run is not over: its completion still comes
 * through `subscribeCompletion`.
 */
export function subscribeParkedAnswer(fn: ParkedAnswerListener): () => void {
  parkedAnswerListeners.add(fn);
  return () => {
    parkedAnswerListeners.delete(fn);
  };
}

export function removeTask(taskId: string): boolean {
  windowRuns.get(taskId)?.abort();
  windowRuns.delete(taskId);
  const ok = store.delete(taskId);
  completedOutputTokens.delete(taskId);
  pendingEvictions.delete(taskId);
  const timer = evictionTimers.get(taskId);
  if (timer !== undefined) clearTimeout(timer.timer);
  evictionTimers.delete(taskId);
  if (ok) emit();
  return ok;
}

/**
 * User close of a panel row: the task and its whole descendant tree leave the
 * store now instead of waiting out eviction. A run still live is stopped first
 * so no orphan keeps streaming into a row that no longer exists.
 */
export function removeTaskTree(taskId: string): boolean {
  const root = store.get(taskId);
  if (root === undefined) return false;
  if (root.status === "running") stopTaskForUser(root);
  const ids: string[] = [];
  const collect = (id: string): void => {
    ids.push(id);
    for (const child of store.values()) {
      if (child.kind === "agent" && child.parentTaskId === id) collect(child.id);
    }
  };
  collect(taskId);
  let removed = false;
  for (const id of ids) removed = removeTask(id) || removed;
  return removed;
}

export function clear(): void {
  for (const controller of windowRuns.values()) controller.abort();
  windowRuns.clear();
  store.clear();
  completedOutputTokens.clear();
  evictionHolds.clear();
  pendingEvictions.clear();
  for (const entry of evictionTimers.values()) clearTimeout(entry.timer);
  evictionTimers.clear();
  runTokenCounter = 0;
  answerCounter = 0;
  resetTaskOutputPathPins();
  emit();
}

export function registerBackgroundTaskKernelProvider(): void {
  registerBackgroundTaskProvider({
    subscribeCompletion: (fn) => subscribeCompletion((task) => fn(task as never)),
  });
}

registerBackgroundTaskKernelProvider();
