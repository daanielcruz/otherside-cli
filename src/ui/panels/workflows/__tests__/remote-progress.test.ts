import { describe, expect, it } from "bun:test";
import { tallyWorkflowAgentCounts } from "@/engine/background/workflows/runtime/progress/merge.ts";
import type {
  WorkflowAgentStatus,
  WorkflowTaskLifecycle,
} from "@/engine/background/workflows/runtime/store/types.ts";
import {
  mergedPhases,
  snapshotItem,
  type WorkflowListItem,
  workflowRecoverySummary,
} from "@/ui/panels/workflows/items.ts";
import {
  sessionWorkflowProgress,
  workflowProgressPayload,
} from "@/ui/panels/workflows/remote-progress.ts";

const START = Date.UTC(2026, 0, 1);

let nextIndex = 0;
function agent(overrides: Partial<WorkflowAgentStatus> = {}): WorkflowAgentStatus {
  nextIndex += 1;
  return {
    type: "workflow_agent",
    index: nextIndex,
    label: `agent-${nextIndex}`,
    phaseTitle: "Review",
    state: "done",
    queuedAt: START,
    startedAt: START,
    lastProgressAt: START + 1_000,
    ...overrides,
  };
}

/** An agent still waiting for a slot: it never received a start time. */
function waiting(overrides: Partial<WorkflowAgentStatus> = {}): WorkflowAgentStatus {
  const { startedAt: _neverGranted, ...queued } = agent(overrides);
  return queued;
}

function item(overrides: Partial<WorkflowListItem> = {}): WorkflowListItem {
  return {
    id: "task-1",
    runId: "wf_placeholder01",
    name: "placeholder-review",
    description: "",
    status: "running",
    agentCount: 0,
    totalTokens: 0,
    durationMs: 5_000,
    startTime: START,
    script: "",
    phases: [
      { index: 0, title: "Review" },
      { index: 1, title: "Verify" },
    ],
    workflowProgress: [],
    live: true,
    ...overrides,
  };
}

function project(source: WorkflowListItem) {
  return workflowProgressPayload({ item: source, sessionId: "session-1", callId: "call-1" });
}

describe("the workflow progress snapshot", () => {
  it("names the run, its status, its current phase and every declared phase", () => {
    const payload = project(
      item({
        workflowProgress: [
          agent(),
          agent({ state: "start" }),
          waiting({ phaseTitle: "Verify", state: "start" }),
        ],
      }),
    );

    expect(payload).toMatchObject({
      session_id: "session-1",
      run_id: "wf_placeholder01",
      call_id: "call-1",
      name: "placeholder-review",
      status: "running",
      current_phase: "Review",
    });
    expect(payload.phases).toEqual([
      { title: "Review", status: "running", done: 1, running: 1, failed: 0, total: 2 },
      { title: "Verify", status: "running", done: 0, running: 0, failed: 0, total: 1 },
    ]);
    expect(payload.totals).toEqual({
      done: 1,
      running: 1,
      queued: 1,
      failed: 0,
      refused: 0,
      skipped: 0,
      stopped: 0,
      total: 3,
    });
  });

  it("agrees with the /workflows detail on the done and total counts", () => {
    const source = item({
      agentCount: 6,
      workflowProgress: [agent(), agent(), agent({ state: "error", skipped: true })],
    });
    const panel = tallyWorkflowAgentCounts({
      phases: mergedPhases(source),
      declaredAgentCount: source.agentCount,
    });

    const payload = project(source);

    expect(payload.totals.done).toBe(panel.doneAgents);
    expect(payload.totals.total).toBe(panel.totalAgents);
    expect(payload.totals.skipped).toBe(panel.skippedAgents ?? 0);
    expect(payload.totals.total).toBe(6);
  });

  it("separates refusals from other failures and names each failing agent's route", () => {
    const payload = project(
      item({
        workflowProgress: [
          agent({
            label: "verify:auth",
            phaseTitle: "Verify",
            state: "error",
            failureCategory: "refusal",
            route: { provider: "anthropic", model: "placeholder-model" },
          }),
          agent({
            label: "verify:cache",
            phaseTitle: "Verify",
            state: "error",
            failureCategory: "quota_or_routing",
            provider: "deepseek",
            model: "placeholder-flash",
          }),
          agent({ phaseTitle: "Verify", state: "error" }),
        ],
      }),
    );

    expect(payload.totals.failed).toBe(2);
    expect(payload.totals.refused).toBe(1);
    expect(payload.failures_total).toBe(3);
    expect(payload.failures.slice(0, 2)).toEqual([
      {
        label: "verify:auth",
        phase: "Verify",
        category: "refusal",
        provider: "anthropic",
        model: "placeholder-model",
      },
      {
        label: "verify:cache",
        phase: "Verify",
        category: "quota_or_routing",
        provider: "deepseek",
        model: "placeholder-flash",
      },
    ]);
    expect(payload.failures[2]?.category).toBe("error");
  });

  it("names at most twenty failing agents and counts the rest", () => {
    const failing = Array.from({ length: 25 }, () => agent({ state: "error" }));

    const payload = project(item({ workflowProgress: failing }));

    expect(payload.failures).toHaveLength(20);
    expect(payload.failures_total).toBe(25);
  });

  it("does not count a stopped or skipped agent as failing", () => {
    const payload = project(
      item({
        workflowProgress: [
          agent({ state: "error", stopped: true }),
          agent({ state: "error", skipped: true }),
        ],
      }),
    );

    expect(payload.failures).toEqual([]);
    expect(payload.totals).toMatchObject({ failed: 0, stopped: 1, skipped: 1 });
  });

  it("reads an interrupted run's unfinished agents as stopped", () => {
    const payload = project(
      item({ status: "interrupted", workflowProgress: [agent(), agent({ state: "start" })] }),
    );

    expect(payload.status).toBe("interrupted");
    expect(payload.totals).toMatchObject({ done: 1, running: 0, stopped: 1 });
  });

  it("carries the same preserved, reused and current split the detail prints", () => {
    const source = item({
      historicalSuccesses: 2,
      workflowProgress: [
        agent({ historical: true }),
        agent({ historical: true }),
        agent({ cached: true }),
        agent({ state: "start" }),
      ],
    });

    const payload = project(source);

    expect(payload.recovery).toEqual({ preserved: 2, reused: 1, current: 1 });
    expect(workflowRecoverySummary(source)).toBe("2 preserved · 1 reused · 1 current attempt");
  });

  it("leaves the recovery split out of a run with no history", () => {
    expect(project(item({ workflowProgress: [agent()] })).recovery).toBeUndefined();
  });

  it("stamps a moving run with its last progress, so an idle run repeats itself exactly", () => {
    const source = item({ workflowProgress: [agent({ lastProgressAt: START + 4_000 })] });

    expect(project(source).updated_at).toBe(new Date(START + 4_000).toISOString());
    expect(JSON.stringify(project(source))).toBe(JSON.stringify(project(source)));
  });

  it("stamps a settled run with when it ended", () => {
    const payload = project(item({ status: "completed", durationMs: 9_000 }));

    expect(payload.started_at).toBe(new Date(START).toISOString());
    expect(payload.updated_at).toBe(new Date(START + 9_000).toISOString());
  });

  it("projects a run read back from disk the same way as a live one", () => {
    const payload = project(
      snapshotItem({
        taskId: "task-1",
        runId: "wf_placeholder01",
        status: "running",
        agentCount: 1,
        totalTokens: 0,
        durationMs: 1_000,
        startTime: START,
        script: "",
        workflowProgress: [agent()],
      } as Parameters<typeof snapshotItem>[0]),
    );

    expect(payload.status).toBe("interrupted");
  });
});

describe("the session's workflow runs", () => {
  function task(overrides: Partial<WorkflowTaskLifecycle>): WorkflowTaskLifecycle {
    return {
      id: "task-1",
      type: "local_workflow",
      status: "running",
      parentToolCallId: "call-1",
      workflowRunId: "wf_placeholder01",
      cwd: "/placeholder/project",
      sessionId: "session-1",
      workflowName: "placeholder-review",
      description: "",
      workflowProgress: [],
      progressVersion: 0,
      agentCount: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      logs: [],
      startedAt: START,
      abortController: new AbortController(),
      ...overrides,
    };
  }

  it("projects only the runs this session launched, each under its tool call", () => {
    const payloads = sessionWorkflowProgress(
      [task({}), task({ id: "task-2", sessionId: "session-2", workflowRunId: "wf_placeholder02" })],
      "session-1",
    );

    expect(payloads.map((payload) => [payload.run_id, payload.call_id])).toEqual([
      ["wf_placeholder01", "call-1"],
    ]);
  });
});
