import { pendingMainInboxMessages } from "@/engine/agents/main-inbox.ts";
import { pendingAgentSteers } from "@/engine/background/subagents/fork/steering.ts";
import {
  agentTaskRoute,
  type BackgroundTask,
  get as getBackgroundTask,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import { aggregateSubtreeProgress } from "@/engine/background/tasks/progress.ts";
import { defaultEffortForModel } from "@/engine/model/catalog.ts";
import type { ContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { BrokerState } from "@/store/app-store/broker.ts";
import { appStore } from "@/store/app-store/index.ts";
import type { SpinnerMode, ThinkingStatus } from "@/store/app-store/slices/view.ts";
import { readLiveOutputTokens } from "@/store/live-tokens/index.ts";
import { type QueuedMessage, queueStore } from "@/store/queue-store/index.ts";
import { generatorActiveRef, turnStartedAtRef } from "@/store/turn-run/index.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";

const EMPTY_STEERS: ThreadQueue = { queued: [], waitingAgentMessages: 0, isBusyLeader: false };

/** The id of the open agent's document, for surfaces that only need to branch. */
export function viewedAgentId(): string | null {
  return appStore.getState().view.viewingAgentId;
}

/** Every readout returns to the leader if the task disappears before its document closes. */
function viewedAgent(): BackgroundTask | null {
  const id = viewedAgentId();
  return id === null ? null : (getBackgroundTask(id) ?? null);
}

export function viewedStatus() {
  const agent = viewedAgent();
  return {
    agent,
    broker: threadBroker(agent),
    context: agent === null ? appStore.getState().usage.mainLastContext : contextFor(agent),
  };
}

/**
 * An agent answers for its own route and effort but keeps the leader's permission
 * mode and Multi-provider setting: those govern the session, not the thread inside it.
 */
export function threadBroker(agent: BackgroundTask | null): BrokerState {
  const leader = readStringViewBrokerState();
  if (agent === null) return leader;
  const route = routeOf(agent, leader);
  return {
    ...leader,
    ...route,
    effort: agent.effort ?? defaultEffortForModel(route),
    ultracode: false,
  };
}

function routeOf(task: BackgroundTask, fallback: BrokerState): ProviderModelRoute {
  const { provider, model } = agentTaskRoute(task) ?? fallback;
  return { provider, model };
}

function contextFor(task: BackgroundTask): ContextUsageSnapshot {
  // An agent reports what it spent, and nothing about the leader's cache.
  return {
    inputTokens: task.inputTokens,
    outputTokens: task.outputTokens,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    ...(task.contextTokens !== undefined ? { contextTokens: task.contextTokens } : {}),
  };
}

export function viewedThreadBusy(): boolean {
  return busyFor(viewedAgent());
}

/** Whether a thread is mid-turn: the leader by its generator, an agent by its run. */
function busyFor(task: BackgroundTask | null): boolean {
  if (task === null) return generatorActiveRef.current;
  // A parked fork (turn ended, live owned work) is alive but not mid-turn:
  // no spinner, no live elapsed — a steer or child notification wakes it.
  return task.status === "running" && task.parkedAt === undefined;
}

const AGENT_THOUGHT_HOLD_MS = 2_000;

export interface ViewedProgress {
  readonly agent: BackgroundTask | null;
  readonly busy: boolean;
  readonly startedAt: number | null;
  readonly verb: string | null;
  readonly spinnerMode: SpinnerMode;
  readonly thinkingStatus: ThinkingStatus;
}

function agentThinkingStatus(agent: BackgroundTask, now: number): ThinkingStatus {
  if (agent.thinkingStartedAt !== undefined) return "thinking";
  if (agent.lastThought && now - agent.lastThought.endedAt < AGENT_THOUGHT_HOLD_MS) {
    return agent.lastThought.durationMs;
  }
  return null;
}

export function viewedProgress(now = Date.now()): ViewedProgress {
  const agent = viewedAgent();
  const busy = busyFor(agent);
  const view = appStore.getState().view;
  if (agent === null) {
    return {
      agent,
      busy,
      startedAt: view.progressStartedAt ?? turnStartedAtRef.current,
      verb: null,
      spinnerMode: view.spinnerMode,
      thinkingStatus: view.thinkingStatus,
    };
  }
  return {
    agent,
    busy,
    startedAt: busy ? agent.startedAt : null,
    verb: "Running",
    spinnerMode: agent.streamingOutput ? "responding" : "requesting",
    thinkingStatus: busy ? agentThinkingStatus(agent, now) : null,
  };
}

/** Only the live spinner needs to walk the agent's subtree. */
export function threadOutputTokens(agent: BackgroundTask | null): number {
  if (agent === null) return readLiveOutputTokens();
  return aggregateSubtreeProgress(agent.id, listBackgroundTasks()).tokenCount;
}

interface ThreadQueue {
  readonly queued: readonly QueuedMessage[];
  readonly waitingAgentMessages: number;
  readonly isBusyLeader: boolean;
}

export function viewedQueue(): ThreadQueue {
  const agent = viewedAgent();
  if (agent === null) {
    return {
      queued: queueStore.getState().messages,
      waitingAgentMessages: pendingMainInboxMessages().length,
      isBusyLeader: busyFor(null),
    };
  }
  if (agent.forkId === undefined) return EMPTY_STEERS;
  const steers = pendingAgentSteers(agent.forkId);
  const queued: QueuedMessage[] = [];
  for (const [index, steer] of steers.entries()) {
    if (steer.agentMessage !== undefined) continue;
    queued.push({ id: steer.queueId ?? `steer-${index}`, text: steer.text, expanded: steer.text });
  }
  return { queued, waitingAgentMessages: steers.length - queued.length, isBusyLeader: false };
}
