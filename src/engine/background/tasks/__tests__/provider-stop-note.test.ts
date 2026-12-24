import { afterEach, describe, expect, it } from "bun:test";
import { emitQueue } from "@/engine/queue/emit.ts";
import { formatResetTime } from "@/kernel/std/intl.ts";
import {
  getRuntimeKind,
  type RuntimeKind,
  setRuntimeKind,
} from "@/kernel/std/proc/runtime-mode.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";
import {
  completeTask,
  get as getBackgroundTask,
  observeTaskForkStatus,
  removeTask,
  reopenTask,
  startTask,
} from "../background.ts";
import { AGENT_NOTIFICATION_NOTE } from "../notification.ts";

const TAIL =
  "A new Agent call would start with no memory. Each later stop notifies again under this task-id.";

const STOP_NOTES = {
  limit: {
    lead: "This agent stopped on its provider's usage or rate limit and kept its context.",
    wait: "once the limit lifts",
  },
  outage: {
    lead: "This agent stopped because its provider was unavailable or overloaded, and kept its context.",
    wait: "once the provider answers again",
  },
  sign_in: {
    lead: "This agent stopped because its provider did not accept its sign-in, and kept its context.",
    wait: "once the user signs in to that provider again",
  },
} as const;

function ownRouteNote(stop: keyof typeof STOP_NOTES): string {
  const { lead, wait } = STOP_NOTES[stop];
  return `${lead} To continue it, SendMessage to this task-id ${wait}. ${TAIL}`;
}

function anyRouteNote(stop: keyof typeof STOP_NOTES): string {
  const { lead, wait } = STOP_NOTES[stop];
  return `${lead} To continue it, SendMessage to this task-id: on its own route ${wait}, or now on another provider and model with \`routing\`. ${TAIL}`;
}

const PROVIDER_STOPS: [RequestFailure, keyof typeof STOP_NOTES][] = [
  ["usage_limit", "limit"],
  ["rate_limited", "limit"],
  ["transient", "outage"],
  ["auth", "sign_in"],
];

// The agent caused these, or another route must not be used to get around them.
const OTHER_FAILURES: (RequestFailure | undefined)[] = [
  "rejected",
  "context_full",
  "unclassified",
  "model_unavailable",
  "verification",
  "billing",
  undefined,
];

const ROUTE = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const PARENT_AGENT = "parent-agent-1";
const runtimeBefore = getRuntimeKind();
const startedTasks: string[] = [];
const releases: (() => void)[] = [];

afterEach(() => {
  for (const id of startedTasks.splice(0)) removeTask(id);
  for (const release of releases.splice(0)) release();
  emitQueue._resetForTests();
  setRuntimeKind(runtimeBefore);
});

interface Run {
  /** Absent: the run finished. */
  failed?: { failure: RequestFailure | undefined };
  multiProvider: boolean;
  runtime: RuntimeKind;
  owner?: string;
  resetEpochMs?: number;
}

function observe(taskId: string, event: Parameters<typeof observeTaskForkStatus>[1]["event"]) {
  observeTaskForkStatus(taskId, { event, cwd: "/workspace", multiProvider: false });
}

/** Plays one run's fork events onto the task, then completes it. */
function playRun(taskId: string, run: Run): void {
  observeTaskForkStatus(taskId, {
    event: { kind: "fork_start", forkId: taskId, name: "worker", ...ROUTE },
    cwd: "/workspace",
    multiProvider: run.multiProvider,
  });
  const failure = run.failed?.failure;
  if (failure === "usage_limit" || failure === "rate_limited") {
    observe(taskId, {
      kind: "fork_quota_exhausted",
      forkId: taskId,
      ...ROUTE,
      resetEpochMs: run.resetEpochMs ?? null,
      message: "limit reached",
      reason: failure === "usage_limit" ? "quota" : "rate_limited",
    });
  }
  const isError = run.failed !== undefined;
  const output = isError ? "fork error: stopped" : "done";
  observe(taskId, {
    kind: "fork_complete",
    forkId: taskId,
    output,
    isError,
    ...(failure !== undefined ? { failure } : {}),
  });
  completeTask(taskId, { content: output, isError });
}

function lastNote(taskId: string): string | undefined {
  const generation = getBackgroundTask(taskId)?.runGeneration;
  const item = emitQueue
    .peek({ class: "deferred_output" })
    .find((queued) => queued.replayKey === `bg:${taskId}:${generation}`);
  if (item?.payload.kind !== "task_notification_xml") return undefined;
  return /<note>([\s\S]*?)<\/note>/.exec(item.payload.text)?.[1];
}

function startAgent(run: Pick<Run, "runtime" | "owner">): string {
  setRuntimeKind(run.runtime);
  if (run.owner !== undefined) releases.push(emitQueue.registerOwner(run.owner));
  const task = startTask({
    parentToolCallId: `call-${startedTasks.length}`,
    agentName: "worker",
    isBackgrounded: true,
    ...(run.owner !== undefined ? { ownerId: run.owner } : {}),
  });
  startedTasks.push(task.id);
  return task.id;
}

/** Runs one backgrounded agent to the given stop and returns the <note> it notified with. */
function noteAfter(run: Run): string | undefined {
  const taskId = startAgent(run);
  playRun(taskId, run);
  return lastNote(taskId);
}

function situation(multiProvider: boolean, runtime: "interactive" | "print"): string {
  return `setting ${multiProvider ? "on" : "off"}, ${runtime === "interactive" ? "attended" : "unattended"}`;
}

describe("the note on a backgrounded agent's notification", () => {
  const rows: [string, Run, string][] = [];
  for (const [failure, stop] of PROVIDER_STOPS) {
    for (const multiProvider of [true, false]) {
      for (const runtime of ["interactive", "print"] as const) {
        const offersRouting = multiProvider && runtime === "interactive";
        rows.push([
          `${failure}, ${situation(multiProvider, runtime)}`,
          { failed: { failure }, multiProvider, runtime },
          offersRouting ? anyRouteNote(stop) : ownRouteNote(stop),
        ]);
      }
    }
    rows.push([
      `${failure}, setting on, outside the terminal, the main conversation notified`,
      { failed: { failure }, multiProvider: true, runtime: "acp" },
      anyRouteNote(stop),
    ]);
    rows.push([
      `${failure}, setting on, outside the terminal, a parent agent notified`,
      { failed: { failure }, multiProvider: true, runtime: "acp", owner: PARENT_AGENT },
      ownRouteNote(stop),
    ]);
  }
  for (const failure of OTHER_FAILURES) {
    for (const multiProvider of [true, false]) {
      for (const runtime of ["interactive", "print"] as const) {
        rows.push([
          `${failure ?? "an unclassified failure"}, ${situation(multiProvider, runtime)}`,
          { failed: { failure }, multiProvider, runtime },
          AGENT_NOTIFICATION_NOTE,
        ]);
      }
    }
  }
  for (const multiProvider of [true, false]) {
    for (const runtime of ["interactive", "print"] as const) {
      rows.push([
        `a finished agent, ${situation(multiProvider, runtime)}`,
        { multiProvider, runtime },
        AGENT_NOTIFICATION_NOTE,
      ]);
    }
  }

  it.each(rows)("%s", (_situation, run, expected) => {
    expect(noteAfter(run)).toBe(expected);
  });

  it("names the reset time when the limit reports one", () => {
    const resetEpochMs = Date.now() + 2 * 60 * 60 * 1000;
    const resetsAt = formatResetTime(Math.floor(resetEpochMs / 1000));
    expect(
      noteAfter({
        failed: { failure: "usage_limit" },
        multiProvider: false,
        runtime: "interactive",
        resetEpochMs,
      }),
    ).toBe(
      ownRouteNote("limit").replace("once the limit lifts", `once the limit resets (${resetsAt})`),
    );
  });

  it("does not carry a provider stop into a reopened run whose events were not observed", () => {
    const run: Run = {
      failed: { failure: "transient" },
      multiProvider: true,
      runtime: "interactive",
    };
    const taskId = startAgent(run);
    playRun(taskId, run);
    expect(lastNote(taskId)).toBe(anyRouteNote("outage"));

    reopenTask(taskId);
    completeTask(taskId, { content: "fork error: stopped", isError: true });
    expect(lastNote(taskId)).toBe(AGENT_NOTIFICATION_NOTE);
  });
});
