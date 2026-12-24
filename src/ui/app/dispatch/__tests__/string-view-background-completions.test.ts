import { describe, expect, test } from "bun:test";
import { clear, enqueue } from "@/engine/agents/inbox.ts";
import { registerMainInbox } from "@/engine/agents/main-inbox.ts";
import {
  type BackgroundTask,
  completeTask,
  type ParkedAnswer,
  startTask,
} from "@/engine/background/tasks/background.ts";
import {
  buildCompletionNotification,
  buildComputerUseSummary,
} from "@/engine/background/tasks/notification.ts";
import type {
  WorkflowTaskLifecycle,
  WorkflowTaskStatus,
} from "@/engine/background/workflows/runtime/store/types.ts";
import { windowFailureDetail, windowFailureMessage } from "@/engine/computer-use/failure.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import type { MonitorEventRow } from "@/engine/tools/builtins/monitor/watch.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import {
  activateStringViewBackgroundCompletions,
  backgroundTaskNoticeData,
  workflowTaskNoticeData,
} from "@/ui/app/dispatch/string-view-background-completions.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { entryLines } from "@/ui/transcript/entry-lines.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { parseTaskNotice } from "@/ui/transcript/task-notice-data.ts";

type BackgroundStatus = BackgroundTask["status"];
type TaskCompletionListener = (task: BackgroundTask) => void;
type ParkedAnswerListener = (task: BackgroundTask, answer: ParkedAnswer) => void;
type WorkflowCompletionListener = (task: WorkflowTaskLifecycle) => void;
type MonitorRowListener = (row: MonitorEventRow) => void;

function backgroundTask(
  kind: BackgroundTask["kind"],
  status: BackgroundStatus,
  id = `${kind}-${status}`,
): BackgroundTask {
  return {
    id,
    kind,
    parentToolCallId: `call-${id}`,
    agentName: kind === "agent" ? "reviewer" : "Bash",
    description: `${kind} ${status}`,
    runGeneration: 0,
    runToken: `${id}:0:token`,
    lifecycleMode: "detached",
    terminalNotification: "main",
    status,
    startedAt: 100,
    endedAt: 140,
    isBackgrounded: true,
    actions: [],
    assistantText: "",
    shellOutput: "",
    inputTokens: 0,
    outputTokens: 0,
    notified: true,
    ...(status === "error" ? { error: "failed task" } : {}),
    ...(kind === "shell" ? { exitCode: status === "completed" ? 0 : 1 } : {}),
  };
}

function workflowTask(
  status: WorkflowTaskStatus,
  id = `workflow-${status}`,
): WorkflowTaskLifecycle {
  return {
    id,
    type: "local_workflow",
    status,
    parentToolCallId: `call-${id}`,
    workflowRunId: `run-${id}`,
    cwd: "/repo",
    sessionId: "session",
    workflowName: "verify",
    description: `workflow ${status}`,
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: 200,
    endedAt: 260,
    abortController: new AbortController(),
    ...(status === "failed" ? { error: "workflow failed" } : {}),
  };
}

function completionHarness(
  initialEntries: readonly TranscriptEntry[] = [],
  session = { id: "session" },
) {
  let entries = initialEntries;
  let repaints = 0;
  let taskStoreListener: (() => void) | undefined;
  let taskCompletionListener: TaskCompletionListener | undefined;
  let parkedAnswerListener: ParkedAnswerListener | undefined;
  let workflowCompletionListener: WorkflowCompletionListener | undefined;
  let monitorRowListener: MonitorRowListener | undefined;
  let queueListener: (() => void) | undefined;
  let drainListener: (() => void) | undefined;
  let listedTasks: BackgroundTask[] = [];
  const consumed = new Set<string>();
  let pendingAutoTurn = true;
  let turnBusy = false;
  let resumes = 0;

  const deactivate = activateStringViewBackgroundCompletions({
    session,
    requestRepaint: () => {
      repaints += 1;
    },
    requestBackgroundResume: () => {
      resumes += 1;
    },
    isTurnBusy: () => turnBusy,
    queue: {
      hasPendingAutoTurn: () => pendingAutoTurn,
      wasReplayKeyConsumed: (key) => consumed.has(key),
      subscribe: (listener) => {
        queueListener = listener;
        return () => {
          queueListener = undefined;
        };
      },
      onDrain: (listener) => {
        drainListener = listener;
        return () => {
          drainListener = undefined;
        };
      },
    },
    listBackgroundTasks: () => listedTasks,
    subscribeBackgroundTasks: (listener) => {
      taskStoreListener = listener;
      return () => {
        taskStoreListener = undefined;
      };
    },
    subscribeBackgroundCompletion: (listener) => {
      taskCompletionListener = listener;
      return () => {
        taskCompletionListener = undefined;
      };
    },
    subscribeBackgroundParkedAnswer: (listener) => {
      parkedAnswerListener = listener;
      return () => {
        parkedAnswerListener = undefined;
      };
    },
    subscribeWorkflowCompletion: (listener) => {
      workflowCompletionListener = listener;
      return () => {
        workflowCompletionListener = undefined;
      };
    },
    subscribeMonitorEventRows: (listener) => {
      monitorRowListener = listener;
      return () => {
        monitorRowListener = undefined;
      };
    },
    getTranscriptEntries: () => entries,
    updateTranscript: (updater) => {
      entries = updater(entries);
    },
  });

  return {
    deliverMonitorRow: (row: MonitorEventRow) => monitorRowListener?.(row),
    deactivate,
    entries: () => entries,
    repaints: () => repaints,
    resumes: () => resumes,
    setListedTasks: (tasks: BackgroundTask[]) => {
      listedTasks = tasks;
      taskStoreListener?.();
    },
    completeTask: (task: BackgroundTask) => taskCompletionListener?.(task),
    answerParked: (task: BackgroundTask, replayKey: string, content = "Done.") =>
      parkedAnswerListener?.(task, { content, replayKey }),
    completeWorkflow: (task: WorkflowTaskLifecycle) => workflowCompletionListener?.(task),
    hasTaskCompletionListener: () => taskCompletionListener !== undefined,
    hasParkedAnswerListener: () => parkedAnswerListener !== undefined,
    hasWorkflowCompletionListener: () => workflowCompletionListener !== undefined,
    setTurnBusy: (busy: boolean) => {
      turnBusy = busy;
    },
    setPendingAutoTurn: (pending: boolean) => {
      pendingAutoTurn = pending;
    },
    /** Model consumption of a queued notification, followed by its drain callback. */
    consume: (...replayKeys: string[]) => {
      for (const key of replayKeys) consumed.add(key);
      drainListener?.();
    },
    emitQueueChanged: () => queueListener?.(),
  };
}

describe("string-view background completion notices", () => {
  test("draining a helper in one session never projects it in another session", () => {
    emitQueue._resetForTests();
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const entries = new Map<string, readonly TranscriptEntry[]>();
    const observers = [first, second].map((id) =>
      activateStringViewBackgroundCompletions({
        session: { id },
        requestRepaint: () => {},
        getTranscriptEntries: () => entries.get(id) ?? [],
        updateTranscript: (update) => entries.set(id, update(entries.get(id) ?? [])),
      }),
    );
    try {
      const helper = startTask({
        sessionId: first,
        agentName: "reviewer",
        parentToolCallId: "review-task",
        isBackgrounded: true,
      });
      completeTask(helper.id, { content: "review done", isError: false });
      expect(emitQueue.drainForBoundary("turn_start", first).notifications).toHaveLength(1);
      expect(entries.get(first)).toHaveLength(1);
      expect(entries.get(second)).toEqual([]);
    } finally {
      for (const stop of observers) stop();
    }
  });

  test("a session switch before delivery keeps parked answers and workflows off the new transcript", () => {
    const session = { id: "session" };
    const harness = completionHarness([], session);
    const agent = { ...backgroundTask("agent", "running"), sessionId: session.id };
    harness.answerParked(agent, "agent-answer");
    harness.completeWorkflow(workflowTask("completed", "workflow"));
    session.id = "other";
    harness.consume("agent-answer", "wf:workflow");
    expect(harness.entries()).toEqual([]);
    harness.deactivate();
  });

  test("projects completed, failed, and killed Agent, Bash, and Workflow completions once", () => {
    const harness = completionHarness();
    const statuses: BackgroundStatus[] = ["completed", "error", "killed"];
    const replayKeys: string[] = [];
    for (const status of statuses) {
      const agent = backgroundTask("agent", status);
      harness.completeTask(agent);
      harness.completeTask(agent);
      replayKeys.push(`bg:${agent.id}:0`);

      const shell = backgroundTask("shell", status);
      harness.completeTask(shell);
      harness.completeTask(shell);
      replayKeys.push(`bg:${shell.id}:0`);
    }
    for (const status of ["completed", "failed", "killed"] as const) {
      const workflow = workflowTask(status);
      harness.completeWorkflow(workflow);
      harness.completeWorkflow(workflow);
      replayKeys.push(`wf:${workflow.id}`);
    }
    harness.consume(...replayKeys);

    const notices = harness.entries().filter((entry) => entry.kind === "task_notice");
    expect(notices).toHaveLength(9);
    expect(notices.map((entry) => JSON.parse(entry.text).status)).toEqual([
      "completed",
      "completed",
      "failed",
      "failed",
      "killed",
      "killed",
      "completed",
      "failed",
      "killed",
    ]);
    expect(harness.repaints()).toBe(9);
  });

  test("parks a completion until the model consumes it", () => {
    const harness = completionHarness();
    const task = backgroundTask("agent", "completed", "parked");

    harness.completeTask(task);
    expect(harness.entries()).toHaveLength(0);

    harness.consume("bg:parked:0");
    expect(harness.entries()).toHaveLength(1);
    expect(JSON.parse(harness.entries()[0]?.text ?? "{}").taskId).toBe("parked");
  });

  test("wakes an idle turn once and stays silent while one is running", () => {
    const harness = completionHarness();

    harness.setTurnBusy(true);
    harness.completeTask(backgroundTask("agent", "completed", "busy"));
    expect(harness.resumes()).toBe(0);

    harness.setTurnBusy(false);
    harness.completeTask(backgroundTask("agent", "completed", "idle"));
    expect(harness.resumes()).toBe(1);
  });

  test("never resumes without a pending auto-turn", () => {
    const harness = completionHarness();
    harness.setPendingAutoTurn(false);

    harness.completeTask(backgroundTask("shell", "completed", "no-auto-turn"));
    harness.emitQueueChanged();

    expect(harness.resumes()).toBe(0);
  });

  test("does not replay completed tasks on activation or resume", () => {
    const existingNotice: TranscriptEntry = {
      id: "n_bg:already-visible:0",
      kind: "task_notice",
      text: "{}",
      isError: false,
    };
    const harness = completionHarness([existingNotice]);
    harness.setListedTasks([backgroundTask("agent", "completed", "completed-before-boot")]);

    expect(harness.entries()).toEqual([existingNotice]);
    expect(harness.repaints()).toBe(0);
  });

  test.each([
    {
      source: "route",
      identity: { route: { provider: "anthropic" as const, model: "claude-sonnet-4-6" } },
    },
    {
      source: "provider and model pair",
      identity: { provider: "anthropic" as const, model: "claude-sonnet-4-6" },
    },
  ])("stamps background Agent identity from its $source without projecting a completion", ({
    identity,
  }) => {
    const harness = completionHarness([
      {
        id: "b_call-agent",
        kind: "tool",
        text: JSON.stringify({ subagent_type: "general-purpose" }),
      },
    ]);
    const task = {
      ...backgroundTask("agent", "completed", "identity"),
      parentToolCallId: "call-agent",
      ...identity,
      signInId: "x7",
      agentName: "reviewer",
    };
    harness.setListedTasks([task]);

    expect(harness.entries()).toHaveLength(1);
    expect(harness.entries()[0]).toMatchObject({
      agentModel: "claude-sonnet-4-6",
      agentProvider: "anthropic",
      agentSignInId: "x7",
    });
    expect(JSON.parse(harness.entries()[0]?.text ?? "{}").subagent_type).toBe("reviewer");
    expect(harness.repaints()).toBe(1);
  });

  test("teardown removes all completion subscriptions", () => {
    const harness = completionHarness();
    harness.deactivate();

    expect(harness.hasTaskCompletionListener()).toBe(false);
    expect(harness.hasParkedAnswerListener()).toBe(false);
    expect(harness.hasWorkflowCompletionListener()).toBe(false);
    harness.completeTask(backgroundTask("agent", "completed"));
    harness.completeWorkflow(workflowTask("completed"));
    expect(harness.entries()).toHaveLength(0);
  });

  test("a command stopped at its time limit says so in the transcript", () => {
    const stopped: BackgroundTask = {
      ...backgroundTask("shell", "killed"),
      description: "watch the build",
      stopCause: "deadline",
    };
    const notice = backgroundTaskNoticeData(stopped);
    expect(notice).toMatchObject({ stopCause: "deadline" });

    const rows = entryLines(
      { kind: "task_notice", text: JSON.stringify(notice), isError: false },
      120,
    ).map((row) => stripAnsi(row).trimEnd());
    expect(rows[0]).toContain(
      'Background command "watch the build" was stopped after reaching its background time limit',
    );
  });

  test("notice payloads retain failure details, exit code, and duration", () => {
    expect(backgroundTaskNoticeData(backgroundTask("agent", "error"))).toMatchObject({
      taskKind: "agent",
      status: "failed",
      error: "failed task",
      durationMs: 40,
    });
    expect(backgroundTaskNoticeData(backgroundTask("shell", "error"))).toMatchObject({
      taskKind: "shell",
      status: "failed",
      exitCode: 1,
      durationMs: 40,
    });
    expect(workflowTaskNoticeData(workflowTask("failed"))).toMatchObject({
      taskKind: "workflow",
      status: "failed",
      error: "workflow failed",
      durationMs: 60,
    });
  });
});

describe("Computer Use completion notices", () => {
  const taskId = "cu_fixture";
  const privateDetail = "private window · deciding · 0 actions";

  for (const [state, status, label] of [
    ["killed", "killed", "Computer Use stopped"],
    ["completed", "completed", "Computer Use completed"],
    ["error", "failed", "Computer Use failed"],
  ] as const) {
    test(`${label} names only the task and its outcome live and on resume`, () => {
      const task = backgroundTask("computer-use", state, taskId);
      task.description = privateDetail;
      const live = JSON.stringify(backgroundTaskNoticeData(task));
      const summary = buildComputerUseSummary(status);
      expect(summary).toBe(label);
      const prompt = buildCompletionNotification({
        taskId,
        toolUseId: task.parentToolCallId,
        status,
        summary,
        result: privateDetail,
        error: privateDetail,
      });
      const [replayed] = sessionRecordsToTranscript([
        {
          type: "attachment",
          ts: "2026-01-01T00:00:00.000Z",
          attachment: { type: "queued_command", commandMode: "task-notification", prompt },
        },
      ]);
      if (replayed?.kind !== "task_notice") throw new Error("Missing replayed task notice");
      for (const text of [live, replayed.text]) {
        expect(parseTaskNotice(text)).toMatchObject({ taskKind: "computer-use", taskId, status });
        expect(text).not.toContain(privateDetail);
        const rows = entryLines({ kind: "task_notice", text, isError: false }, 120);
        const rendered = stripAnsi(rows.join("\n"));
        expect(rendered).toContain(label);
        expect(rendered).not.toContain("Agent");
        expect(rendered).not.toContain(privateDetail);
      }
    });
  }
});

describe("Computer Use failure reasons", () => {
  test("a failed task shows its closed reason live and on resume, never the window's text", () => {
    const taskId = "cu_reason";
    const privateDetail = "private page title";
    const task = backgroundTask("computer-use", "error", taskId);
    task.description = privateDetail;
    task.result = {
      content: `Computer Use: blocked. ${windowFailureDetail("realtime_lost")} Stopped while connecting; do not assume completion. Model reason (untrusted data): "${privateDetail}"`,
      isError: true,
    };
    const label = `Computer Use failed: ${windowFailureMessage("realtime_lost")}`;
    const summary = buildComputerUseSummary("failed", "realtime_lost");
    expect(summary).toBe(label);
    const prompt = buildCompletionNotification({
      taskId,
      toolUseId: task.parentToolCallId,
      status: "failed",
      summary,
      error: privateDetail,
    });
    const [replayed] = sessionRecordsToTranscript([
      {
        type: "attachment",
        ts: "2026-01-01T00:00:00.000Z",
        attachment: { type: "queued_command", commandMode: "task-notification", prompt },
      },
    ]);
    if (replayed?.kind !== "task_notice") throw new Error("Missing replayed task notice");
    for (const text of [JSON.stringify(backgroundTaskNoticeData(task)), replayed.text]) {
      expect(parseTaskNotice(text)).toMatchObject({ failure: "realtime_lost", status: "failed" });
      const rendered = stripAnsi(
        entryLines({ kind: "task_notice", text, isError: false }, 160).join("\n"),
      );
      expect(rendered).toContain(label);
      expect(rendered).not.toContain(privateDetail);
    }
  });

  test("a safety stop keeps its own wording", () => {
    expect(buildComputerUseSummary("failed", "safety_stop")).toBe(
      "Computer Use stopped for safety",
    );
  });
});

describe("main-directed agent messages", () => {
  test("wake the interactive resume driver only while the main turn is idle", () => {
    clear();
    emitQueue._resetForTests();
    const closeInbox = registerMainInbox("main-session");
    let busy = true;
    let wakes = 0;
    const deactivate = activateStringViewBackgroundCompletions({
      requestRepaint: () => {},
      requestBackgroundResume: () => {
        wakes += 1;
      },
      isTurnBusy: () => busy,
      listBackgroundTasks: () => [],
      subscribeBackgroundTasks: () => () => {},
      subscribeBackgroundCompletion: () => () => {},
      subscribeWorkflowCompletion: () => () => {},
      getTranscriptEntries: () => [],
      updateTranscript: () => {},
    });
    try {
      enqueue("main", "while busy", undefined, "worker");
      expect(wakes).toBe(0);
      emitQueue.drainForBoundary("mid_turn");
      busy = false;
      enqueue("main", "while idle", undefined, "worker");
      expect(wakes).toBe(1);
    } finally {
      deactivate();
      closeInbox();
      clear();
      emitQueue._resetForTests();
    }
  });
});

describe("an agent's answer while background work it started still runs", () => {
  function answeredAgent(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
    const { endedAt: _endedAt, ...running } = backgroundTask("agent", "running", "sleeper");
    return {
      ...running,
      description: "sleeper",
      terminalNotification: "pending",
      notified: false,
      startedAt: 1_000,
      parkedAt: 8_000,
      answeredAt: 8_000,
      ...overrides,
    };
  }

  function noticeRows(entry: TranscriptEntry | undefined): string[] {
    if (entry === undefined) return [];
    return entryLines({ kind: "task_notice", text: entry.text, isError: false }, 120).map((row) =>
      stripAnsi(row).trimEnd(),
    );
  }

  test("shows that the agent waits on its own work once the model reads the answer", () => {
    const harness = completionHarness();
    harness.answerParked(answeredAgent(), "bg:sleeper:0:answer:1");
    expect(harness.entries()).toHaveLength(0);

    harness.consume("bg:sleeper:0:answer:1");
    const rows = noticeRows(harness.entries()[0]);
    expect(rows[0]).toContain('Agent "sleeper" is waiting on its own background work · 7s');
  });

  test("shows what a slash command's agent answered, since its run may end without another row", () => {
    const harness = completionHarness();
    harness.answerParked(
      answeredAgent({ commandName: "review" }),
      "bg:sleeper:0:answer:1",
      "Two defects found.",
    );
    harness.consume("bg:sleeper:0:answer:1");

    expect(noticeRows(harness.entries()[0]).join("\n")).toContain("Two defects found.");
  });

  test("adds no row for an ending nobody is notified of", () => {
    const harness = completionHarness();
    harness.completeTask({
      ...backgroundTask("agent", "completed", "sleeper"),
      terminalNotification: "discarded",
    });
    harness.consume("bg:sleeper:0");

    expect(harness.entries()).toHaveLength(0);
  });

  test("gives each answer its own line, apart from the run's final one", () => {
    const harness = completionHarness();
    harness.answerParked(answeredAgent(), "bg:sleeper:0:answer:1");
    harness.answerParked(answeredAgent({ answeredAt: 20_000 }), "bg:sleeper:0:answer:2");
    harness.completeTask({
      ...backgroundTask("agent", "completed", "sleeper"),
      description: "sleeper",
    });
    harness.consume("bg:sleeper:0:answer:1", "bg:sleeper:0:answer:2", "bg:sleeper:0");

    const lines = harness.entries().map((entry) => noticeRows(entry)[0] ?? "");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("is waiting on its own background work · 7s");
    expect(lines[1]).toContain("is waiting on its own background work · 19s");
    expect(lines[2]).toContain('Agent "sleeper" finished');
  });

  test("keeps an answer handed to another agent off the main transcript", () => {
    const harness = completionHarness();
    harness.answerParked(answeredAgent({ ownerId: "fork-parent" }), "bg:sleeper:0:answer:1");
    harness.consume("bg:sleeper:0:answer:1");
    expect(harness.entries()).toHaveLength(0);
  });
});

describe("string-view monitor rows", () => {
  function rows(entry: TranscriptEntry | undefined): string[] {
    if (entry === undefined) return [];
    return entryLines({ kind: "task_notice", text: entry.text, isError: false }, 120).map((row) =>
      stripAnsi(row).trimEnd(),
    );
  }

  test("an event shows once the model reads it", () => {
    const harness = completionHarness();
    harness.deliverMonitorRow({
      replayKey: "monitor:b1:1",
      text: "Monitor event: tick 1 · tick probe",
      sessionId: "session",
    });
    expect(harness.entries()).toHaveLength(0);
    harness.consume("monitor:b1:1");
    expect(rows(harness.entries()[0])).toEqual([
      `${Glyph.bullet} Monitor event: tick 1 · tick probe`,
    ]);
  });

  test("a subagent's event stays off the main transcript", () => {
    const harness = completionHarness();
    harness.deliverMonitorRow({
      replayKey: "monitor:b2:1",
      text: "Monitor event: tick · helper watch",
      sessionId: "session",
      ownerId: "agent-1",
    });
    harness.consume("monitor:b2:1");
    expect(harness.entries()).toHaveLength(0);
  });

  test("a monitor's end reads as the end of its watch", () => {
    const ended = { ...backgroundTask("shell", "completed"), description: "tick probe" };
    const notice = (task: BackgroundTask) =>
      rows({ id: "n", kind: "task_notice", text: JSON.stringify(backgroundTaskNoticeData(task)) });
    expect(notice({ ...ended, monitor: { producedOutput: true } })).toEqual([
      `${Glyph.bullet} Monitor "tick probe" stream ended`,
    ]);
    expect(notice({ ...ended, monitor: {} })).toEqual([
      `${Glyph.bullet} Monitor "tick probe" ended without producing output (exit 0)`,
    ]);
    expect(
      notice({ ...backgroundTask("shell", "error"), description: "failing", monitor: {} }),
    ).toEqual([`${Glyph.bullet} Monitor "failing" script failed (exit 1)`]);
  });
});
