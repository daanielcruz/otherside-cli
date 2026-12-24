import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  attachWorkflowProgress,
  createWorkflowProgressRail,
  WORKFLOW_PROGRESS_MIN_INTERVAL_MS,
  type WorkflowProgressPayload,
  type WorkflowProgressRailDeps,
} from "../rails/workflow-progress.ts";

function payload(overrides: Partial<WorkflowProgressPayload> = {}): WorkflowProgressPayload {
  return {
    session_id: "session-1",
    run_id: "wf_run-one",
    call_id: "call-1",
    name: "placeholder-review",
    status: "running",
    current_phase: "Review",
    phases: [{ title: "Review", status: "running", done: 0, running: 1, failed: 0, total: 2 }],
    totals: {
      done: 0,
      running: 1,
      queued: 1,
      failed: 0,
      refused: 0,
      skipped: 0,
      stopped: 0,
      total: 2,
    },
    failures: [],
    failures_total: 0,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function moved(done: number, overrides: Partial<WorkflowProgressPayload> = {}) {
  const base = payload();
  return payload({ ...overrides, totals: { ...base.totals, done, ...overrides.totals } });
}

interface Recorder {
  live: WorkflowProgressPayload[];
  settled: WorkflowProgressPayload[];
  deps: WorkflowProgressRailDeps;
  advance(ms: number): void;
  setReady(ready: boolean): void;
}

function recorder(): Recorder {
  let clock = 10_000;
  let ready = true;
  const live: WorkflowProgressPayload[] = [];
  const settled: WorkflowProgressPayload[] = [];
  return {
    live,
    settled,
    deps: {
      ready: () => ready,
      sendLive: (next) => live.push(next),
      sendSettled: (next) => {
        settled.push(next);
      },
      now: () => clock,
    },
    advance: (ms) => {
      clock += ms;
    },
    setReady: (next) => {
      ready = next;
    },
  };
}

/** The same deps on the wall clock, for the cases that wait for a real timer. */
function onRealClock(deps: WorkflowProgressRailDeps): WorkflowProgressRailDeps {
  const { now: _testClock, ...rest } = deps;
  return rest;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the workflow progress rail", () => {
  let rec: Recorder;
  let dispose: () => void = () => {};

  beforeEach(() => {
    rec = recorder();
  });

  afterEach(() => dispose());

  it("sends a moving run's first snapshot at once", () => {
    const rail = createWorkflowProgressRail(rec.deps);
    dispose = rail.dispose;

    rail.publish(moved(0));

    expect(rec.live).toHaveLength(1);
    expect(rec.settled).toHaveLength(0);
  });

  it("sends a moving run at most once per interval, then its latest state", async () => {
    const rail = createWorkflowProgressRail(onRealClock(rec.deps));
    dispose = rail.dispose;

    rail.publish(moved(0));
    rail.publish(moved(1));
    rail.publish(moved(2));
    expect(rec.live.map((next) => next.totals.done)).toEqual([0]);

    await sleep(WORKFLOW_PROGRESS_MIN_INTERVAL_MS + 50);

    expect(rec.live.map((next) => next.totals.done)).toEqual([0, 2]);
  });

  it("throttles each run on its own", () => {
    const rail = createWorkflowProgressRail(rec.deps);
    dispose = rail.dispose;

    rail.publish(moved(0));
    rail.publish(moved(0, { run_id: "wf_run-two" }));

    expect(rec.live.map((next) => next.run_id)).toEqual(["wf_run-one", "wf_run-two"]);
  });

  it("does not resend a snapshot that did not change", () => {
    const rail = createWorkflowProgressRail(rec.deps);
    dispose = rail.dispose;

    rail.publish(moved(1));
    rec.advance(WORKFLOW_PROGRESS_MIN_INTERVAL_MS * 3);
    rail.publish(moved(1));

    expect(rec.live).toHaveLength(1);
  });

  it("always sends the terminal state at once, durably, inside the interval", () => {
    const rail = createWorkflowProgressRail(rec.deps);
    dispose = rail.dispose;

    rail.publish(moved(1));
    rail.publish(moved(2));
    rail.publish(moved(2, { status: "completed" }));

    expect(rec.live.map((next) => next.totals.done)).toEqual([1]);
    expect(rec.settled.map((next) => next.status)).toEqual(["completed"]);
  });

  it("drops a moving snapshot still waiting once the run settles", async () => {
    const rail = createWorkflowProgressRail(onRealClock(rec.deps));
    dispose = rail.dispose;

    rail.publish(moved(1));
    rail.publish(moved(2));
    rail.publish(moved(2, { status: "failed" }));
    await sleep(WORKFLOW_PROGRESS_MIN_INTERVAL_MS + 50);

    expect(rec.live.map((next) => next.totals.done)).toEqual([1]);
    expect(rec.settled.map((next) => next.status)).toEqual(["failed"]);
  });

  it("holds a terminal state until the session can deliver it, then sends it once", () => {
    rec.setReady(false);
    const rail = createWorkflowProgressRail(rec.deps);
    dispose = rail.dispose;

    rail.publish(moved(2, { status: "killed" }));
    expect(rec.settled).toHaveLength(0);

    rec.setReady(true);
    rail.flush();
    rail.flush();

    expect(rec.settled.map((next) => next.status)).toEqual(["killed"]);
  });

  it("replays only the runs still moving for a companion that came online", () => {
    const rail = createWorkflowProgressRail(rec.deps);
    dispose = rail.dispose;

    rail.publish(moved(1));
    rail.publish(moved(3, { run_id: "wf_run-two", status: "completed" }));
    rec.advance(WORKFLOW_PROGRESS_MIN_INTERVAL_MS);
    rail.replay();

    expect(rec.live.map((next) => next.run_id)).toEqual(["wf_run-one", "wf_run-one"]);
    expect(rec.settled.map((next) => next.run_id)).toEqual(["wf_run-two"]);
  });
});

describe("delivery recovery", () => {
  it("coalesces repeated presence notifications within the per-run interval", async () => {
    const rec = recorder();
    const rail = createWorkflowProgressRail(onRealClock(rec.deps));
    try {
      rail.publish(moved(1));
      rail.replay();
      rail.replay();
      expect(rec.live).toHaveLength(1);
      await sleep(WORKFLOW_PROGRESS_MIN_INTERVAL_MS + 50);
      expect(rec.live).toHaveLength(2);
    } finally {
      rail.dispose();
    }
  });

  it("retries a refused durable write until the broker accepts the terminal state", async () => {
    const rec = recorder();
    let attempts = 0;
    const rail = createWorkflowProgressRail({
      ...onRealClock(rec.deps),
      sendSettled: async (next) => {
        attempts += 1;
        if (attempts === 1) return false;
        rec.settled.push(next);
        return true;
      },
    });
    try {
      rail.publish(moved(2, { status: "completed" }));
      await sleep(WORKFLOW_PROGRESS_MIN_INTERVAL_MS + 50);
      rail.flush();
      expect(attempts).toBe(2);
      expect(rec.settled.map((next) => next.status)).toEqual(["completed"]);
    } finally {
      rail.dispose();
    }
  });

  it("does not overlap durable deliveries or restart one after disposal", async () => {
    const rec = recorder();
    let acknowledge: ((accepted: boolean) => void) | undefined;
    let attempts = 0;
    const rail = createWorkflowProgressRail({
      ...rec.deps,
      sendSettled: () => {
        attempts += 1;
        return new Promise<boolean>((resolve) => {
          acknowledge = resolve;
        });
      },
    });
    rail.publish(moved(2, { status: "completed" }));
    rail.flush();
    rail.flush();
    expect(attempts).toBe(1);
    rail.dispose();
    acknowledge?.(false);
    await sleep(WORKFLOW_PROGRESS_MIN_INTERVAL_MS + 50);
    expect(attempts).toBe(1);
  });
});

describe("attaching the rail to a source", () => {
  it("publishes on every source change and stops listening once stopped", () => {
    const rec = recorder();
    let listener: (() => void) | undefined;
    let current = [moved(0)];
    const feed = attachWorkflowProgress(
      {
        list: () => current,
        subscribe: (next) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
      },
      rec.deps,
    );

    rec.advance(WORKFLOW_PROGRESS_MIN_INTERVAL_MS);
    current = [moved(1, { status: "completed" })];
    listener?.();
    feed.stop();

    expect(rec.live.map((next) => next.totals.done)).toEqual([0]);
    expect(rec.settled.map((next) => next.status)).toEqual(["completed"]);
    expect(listener).toBeUndefined();
  });
});
