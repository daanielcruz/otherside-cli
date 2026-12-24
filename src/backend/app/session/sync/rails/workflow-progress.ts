import type { WorkflowTaskStatus } from "@/kernel/channels/workflow-tasks.ts";

/** The durable session event that keeps a run's settled state in the session history. */
export const WORKFLOW_PROGRESS_EVENT = "workflow_progress";
/** The `op` a moving run's snapshot carries on the env channel's progress event. */
export const WORKFLOW_PROGRESS_OP = "workflow_progress";
/** A moving run reaches the companion at most this often. */
export const WORKFLOW_PROGRESS_MIN_INTERVAL_MS = 1000;
/** The failing agents one snapshot names; the rest are only counted. */
export const WORKFLOW_PROGRESS_MAX_FAILURES = 20;

export type WorkflowProgressPhaseStatus = "pending" | "running" | "done" | "failed";

export interface WorkflowProgressPhase {
  title: string;
  status: WorkflowProgressPhaseStatus;
  done: number;
  running: number;
  failed: number;
  total: number;
}

/** Agent counts by outcome; `failed` and `refused` never overlap. */
export interface WorkflowProgressTotals {
  done: number;
  running: number;
  queued: number;
  failed: number;
  refused: number;
  skipped: number;
  stopped: number;
  total: number;
}

export interface WorkflowProgressFailure {
  label: string;
  phase: string;
  category: string;
  provider?: string;
  model?: string;
}

/** A resumed run's split between agents kept from earlier attempts, replayed, and run now. */
export interface WorkflowProgressRecovery {
  preserved: number;
  reused: number;
  current: number;
}

/** One workflow run as the companion shows it: always a whole snapshot, never a delta. */
export interface WorkflowProgressPayload {
  session_id: string;
  run_id: string;
  call_id: string;
  name: string;
  status: WorkflowTaskStatus;
  current_phase: string;
  phases: WorkflowProgressPhase[];
  totals: WorkflowProgressTotals;
  recovery?: WorkflowProgressRecovery;
  failures: WorkflowProgressFailure[];
  failures_total: number;
  started_at: string;
  updated_at: string;
}

export interface WorkflowProgressRailDeps {
  /** Whether the session can deliver right now; a settled snapshot waits until it can. */
  ready: () => boolean;
  /** Ephemeral delivery for a run that is still moving. */
  sendLive: (payload: WorkflowProgressPayload) => void;
  /** Durable delivery for a run that has come to rest, so the history keeps its outcome. */
  sendSettled: (payload: WorkflowProgressPayload) => Promise<boolean> | void;
  now?: () => number;
}

export interface WorkflowProgressRail {
  publish(payload: WorkflowProgressPayload): void;
  /** Sends every settled snapshot that arrived while the session could not deliver. */
  flush(): void;
  /** Sends each moving run's latest snapshot again, for a companion that just came online. */
  replay(): void;
  dispose(): void;
}

interface RunDelivery {
  lastSentAt: number;
  lastSent: string;
  latest: WorkflowProgressPayload;
  pending: WorkflowProgressPayload | null;
  timer: ReturnType<typeof setTimeout> | null;
  unsentSettled: boolean;
  inFlight: boolean;
  replayPending: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

const isSettled = (payload: WorkflowProgressPayload): boolean => payload.status !== "running";

/**
 * Each run is throttled on its own: a moving run sends at most once per interval,
 * and the latest state it reached once the interval ends. A run at rest goes out at
 * once and durably, replacing any moving state still waiting for its turn.
 */
export function createWorkflowProgressRail(deps: WorkflowProgressRailDeps): WorkflowProgressRail {
  const now = deps.now ?? Date.now;
  const runs = new Map<string, RunDelivery>();
  let disposed = false;

  const cancelPending = (delivery: RunDelivery): void => {
    if (delivery.timer !== null) clearTimeout(delivery.timer);
    delivery.timer = null;
    delivery.pending = null;
    delivery.replayPending = false;
  };

  const record = (delivery: RunDelivery, payload: WorkflowProgressPayload): void => {
    delivery.lastSentAt = now();
    delivery.lastSent = JSON.stringify(payload);
  };

  const sendLive = (delivery: RunDelivery, payload: WorkflowProgressPayload): void => {
    if (disposed || !deps.ready()) return;
    delivery.replayPending = false;
    record(delivery, payload);
    deps.sendLive(payload);
  };

  const retrySettled = (delivery: RunDelivery): void => {
    if (disposed || delivery.retryTimer !== null) return;
    delivery.retryTimer = setTimeout(() => {
      delivery.retryTimer = null;
      if (delivery.unsentSettled) sendSettled(delivery);
    }, WORKFLOW_PROGRESS_MIN_INTERVAL_MS);
    delivery.retryTimer.unref?.();
  };

  const sendSettled = (delivery: RunDelivery): void => {
    if (disposed || delivery.inFlight || !isSettled(delivery.latest)) return;
    delivery.unsentSettled = true;
    if (!deps.ready()) {
      retrySettled(delivery);
      return;
    }
    const payload = delivery.latest;
    delivery.inFlight = true;
    const acknowledge = (accepted: boolean): void => {
      delivery.inFlight = false;
      if (disposed) return;
      if (accepted && JSON.stringify(delivery.latest) === JSON.stringify(payload)) {
        delivery.unsentSettled = false;
        record(delivery, payload);
      }
      if (delivery.unsentSettled) retrySettled(delivery);
    };
    try {
      const result = deps.sendSettled(payload);
      if (result === undefined) acknowledge(true);
      else void result.then(acknowledge, () => acknowledge(false));
    } catch {
      acknowledge(false);
    }
  };

  const flushPending = (delivery: RunDelivery): void => {
    delivery.timer = null;
    const pending = delivery.pending;
    delivery.pending = null;
    const replay = delivery.replayPending;
    delivery.replayPending = false;
    if (pending !== null && (replay || JSON.stringify(pending) !== delivery.lastSent)) {
      sendLive(delivery, pending);
    }
  };

  const scheduleLive = (delivery: RunDelivery, payload: WorkflowProgressPayload): void => {
    const waited = now() - delivery.lastSentAt;
    if (waited >= WORKFLOW_PROGRESS_MIN_INTERVAL_MS && delivery.timer === null) {
      sendLive(delivery, payload);
      return;
    }
    delivery.pending = payload;
    if (delivery.timer !== null) return;
    delivery.timer = setTimeout(
      () => flushPending(delivery),
      Math.max(0, WORKFLOW_PROGRESS_MIN_INTERVAL_MS - waited),
    );
    delivery.timer.unref?.();
  };

  const publish = (payload: WorkflowProgressPayload): void => {
    const existing = runs.get(payload.run_id);
    const delivery: RunDelivery = existing ?? {
      lastSentAt: Number.NEGATIVE_INFINITY,
      lastSent: "",
      latest: payload,
      pending: null,
      timer: null,
      unsentSettled: false,
      inFlight: false,
      replayPending: false,
      retryTimer: null,
    };
    runs.set(payload.run_id, delivery);
    delivery.latest = payload;
    if (JSON.stringify(payload) === delivery.lastSent) return;
    if (isSettled(payload)) {
      cancelPending(delivery);
      sendSettled(delivery);
      return;
    }
    delivery.unsentSettled = false;
    scheduleLive(delivery, payload);
  };

  const flush = (): void => {
    for (const delivery of runs.values()) {
      if (delivery.unsentSettled) sendSettled(delivery);
    }
  };

  const replay = (): void => {
    for (const delivery of runs.values()) {
      if (isSettled(delivery.latest)) continue;
      delivery.replayPending = true;
      scheduleLive(delivery, delivery.latest);
    }
  };

  const dispose = (): void => {
    disposed = true;
    for (const delivery of runs.values()) {
      cancelPending(delivery);
      if (delivery.retryTimer !== null) clearTimeout(delivery.retryTimer);
    }
    runs.clear();
  };

  return { publish, flush, replay, dispose };
}

/** The session's workflow runs, already projected the way the companion shows them. */
export interface WorkflowProgressSource {
  list(): WorkflowProgressPayload[];
  subscribe(listener: () => void): () => void;
}

export interface WorkflowProgressFeed {
  /** The session row exists now: settle what waited and show what is moving. */
  onRegistered(): void;
  /** A companion came online and missed the moving runs' last snapshots. */
  onCompanionOnline(): void;
  stop(): void;
}

export function attachWorkflowProgress(
  source: WorkflowProgressSource,
  deps: WorkflowProgressRailDeps,
): WorkflowProgressFeed {
  const rail = createWorkflowProgressRail(deps);
  const publishAll = (): void => {
    for (const payload of source.list()) rail.publish(payload);
  };
  const unsubscribe = source.subscribe(publishAll);
  publishAll();
  return {
    onRegistered: () => {
      publishAll();
      rail.flush();
      rail.replay();
    },
    onCompanionOnline: () => rail.replay(),
    stop: () => {
      unsubscribe();
      rail.dispose();
    },
  };
}
