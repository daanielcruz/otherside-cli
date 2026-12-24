import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import * as tasks from "@/engine/background/tasks/background.ts";
import {
  buildCompletionNotification,
  buildComputerUseSummary,
  type TaskNotificationStatus,
} from "@/engine/background/tasks/notification.ts";
import { bindWindowCall, localWindowTurn } from "@/engine/computer-use/access.ts";
import type { WindowFailureCode } from "@/engine/computer-use/failure.ts";
import { activeWindowTask, manageWindow } from "@/engine/computer-use/mission.ts";
import {
  computerUseSignal,
  disableComputerUse,
  enableComputerUse,
} from "@/engine/computer-use/session.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { discardMetaMessages, peekPreTurnMetaEntries } from "@/engine/queue/meta-messages.ts";
import { Session, type SessionRecord } from "@/engine/session/index.ts";
import type { ApprovalNoticeClock } from "@/engine/voice/approval-notice.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import { holdConversation } from "@/engine/voice/conversation-holder.ts";
import {
  queueSpokenTurnReminder,
  WORK_CANCELLED,
  waitingForDecisionNotice,
} from "@/engine/voice/spoken-work.ts";
import { ask, mountPermissionPrompt } from "@/kernel/channels/permission.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { ScriptedVoice } from "@/modes/acp/__tests__/conversation-voice-fixture.ts";
import { createSessionDelegate } from "@/ui/app/voice/delegate.ts";

const ts = "2026-01-01T00:00:00.000Z";
const taskId = "cu_fixture";
const callId = "launch";
const requestId = "spoken";
const text = "Review orders";

function launch(id = taskId, toolCallId = callId): SessionRecord[] {
  return [
    {
      type: "tool_call",
      ts,
      tool_name: "ComputerUse",
      args: { action: "run" },
      call_id: toolCallId,
    },
    {
      type: "tool_result",
      ts,
      call_id: toolCallId,
      result: JSON.stringify({ taskId: id, state: "running", phase: "observing", actions: 0 }),
      is_error: false,
    },
  ];
}

function outcome(
  status: TaskNotificationStatus,
  id = taskId,
  toolUseId = callId,
  failure?: WindowFailureCode,
): SessionRecord {
  return {
    type: "attachment",
    ts,
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      isMeta: true,
      prompt: buildCompletionNotification({
        taskId: id,
        toolUseId,
        status,
        summary: buildComputerUseSummary(status, failure),
        result: "private fixture",
      }),
    },
  };
}

function says(content: string): SessionRecord {
  return { type: "assistant_message", ts, content };
}

function manualClock(): { clock: ApprovalNoticeClock; flush: () => void } {
  const callbacks: Array<() => void> = [];
  let now = 0;
  return {
    clock: {
      now: () => now,
      schedule(delayMs, run) {
        let active = true;
        callbacks.push(() => {
          if (!active) return;
          now += delayMs;
          run();
        });
        return () => {
          active = false;
        };
      },
    },
    flush() {
      for (const run of callbacks.splice(0)) run();
    },
  };
}

async function spokenTurn(clock?: ApprovalNoticeClock) {
  const session = new Session(crypto.randomUUID(), tmpdir());
  const provider = new ScriptedVoice();
  let turn = Promise.withResolvers<void>();
  let settled = Promise.withResolvers<void>();
  let running = false;
  let stops = 0;
  let windowStops = 0;
  let nextRead = Promise.withResolvers<void>();
  const held = holdConversation({
    session,
    component: new FakeAudioComponent(),
    provider,
    providerId: "anthropic",
    providerName: provider.label,
    settings: {},
    delegate: createSessionDelegate({
      session,
      isIdle: () => !running,
      isRunning: () => running,
      stop: () => {
        stops++;
        turn.resolve();
      },
      stopWindow: () => {
        windowStops++;
      },
      ...(clock ? { approvalNoticeClock: clock } : {}),
      submit: async ({ text, turnOptions }) => {
        running = true;
        session.records.push({ type: "user_message", ts, content: text, ...turnOptions });
        await turn.promise;
        running = false;
      },
    }),
    sessionRunning: () => {
      nextRead.resolve();
      return running;
    },
    onEvent(event) {
      if (event.kind === "workSettled") settled.resolve();
    },
  });
  await nextRead.promise;
  provider.work(requestId, text);
  return {
    provider,
    sessionId: session.id,
    write: (...records: SessionRecord[]) => session.records.push(...records),
    setRunning: (value: boolean) => {
      running = value;
    },
    read: () => {
      nextRead = Promise.withResolvers<void>();
      return nextRead.promise;
    },
    endLaunchTurn: async () => {
      turn.resolve();
      turn = Promise.withResolvers<void>();
      await Promise.resolve();
    },
    waitSettled: () => settled.promise,
    resetSettled: () => {
      settled = Promise.withResolvers<void>();
    },
    stops: () => stops,
    windowStops: () => windowStops,
    replies: (id = requestId) => provider.answersTo(id).filter((item) => item.kind !== "step"),
    steps: (id = requestId) => provider.answersTo(id).filter((item) => item.kind === "step"),
    answers: () => provider.call.news.filter((item) => item.kind === "answer"),
    async [Symbol.asyncDispose]() {
      turn.resolve();
      await held.end("stopped", "Test ended");
      discardMetaMessages(session.id);
    },
  };
}

test("a spoken run stays open while Computer Use runs and speaks the session's final answer once", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch(), says("Already completed"));
  await voice.endLaunchTurn();
  await voice.read();
  expect(voice.replies()).toEqual([]);
  expect(JSON.stringify(voice.provider.call.answers)).not.toContain("Already completed");
  expect(voice.answers()).toEqual([]);

  voice.setRunning(true);
  voice.write(outcome("completed"));
  await voice.read();
  voice.write(says("The first reference is Ethical hacking."));
  voice.setRunning(false);
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([
    { kind: "final", text: "The first reference is Ethical hacking." },
  ]);
  expect(voice.answers()).toEqual([]);
  expect(JSON.stringify(voice.provider.call.answers)).not.toContain("private fixture");
  expect(JSON.stringify(voice.provider.call.news)).not.toContain("private fixture");
});

test("confirmations opened while Computer Use runs in background still alert the call", async () => {
  const timer = manualClock();
  const terminal = mountPermissionPrompt(() => {});
  const abort = new AbortController();
  try {
    await using voice = await spokenTurn(timer.clock);
    voice.write(...launch(), says("Working on it."));
    await voice.endLaunchTurn();
    await voice.read();
    expect(voice.replies()).toEqual([]);

    const pending = ask(
      {
        sessionId: voice.sessionId,
        toolName: "ComputerUse",
        localOnly: true,
        argsPreview: '{"action":"click"}',
        rule: null,
        reason: "Review this action once.",
      },
      abort.signal,
    );
    expect(waitingForDecisionNotice()).toBe(
      "Only the app, and no spoken word, can settle what the work waits for: a Computer Use confirmation on screen.",
    );
    timer.flush();
    expect(voice.replies()).toEqual([
      {
        kind: "progress",
        text: "Only the app, and no spoken word, can settle what the work waits for: a Computer Use confirmation on screen.",
      },
    ]);
    abort.abort();
    await pending.catch(() => {});
  } finally {
    terminal.unmount();
  }
});

test("local window progress sends no gestures to the call and a silent stop falls back once", async () => {
  await using voice = await spokenTurn();
  const ref = tasks.startWindowTask({
    sessionId: voice.sessionId,
    parentToolCallId: callId,
    controller: new AbortController(),
    executor: { provider: "anthropic", model: "fixture" },
    description: "Authorized",
  });
  try {
    voice.write(...launch(ref.taskId));
    await voice.endLaunchTurn();
    await voice.read();
    const { answers, news } = voice.provider.call;
    const before = { answers: answers.length, news: news.length };
    for (let action = 1; action <= 20; action++) {
      tasks.updateWindowTask(ref, `Gesture ${action}`);
    }
    await voice.read();
    expect(tasks.get(ref.taskId)?.description).toBe("Gesture 20");
    expect({ answers: answers.length, news: news.length }).toEqual(before);

    voice.write(outcome("killed", ref.taskId), outcome("killed", ref.taskId));
    await voice.read();
    await voice.waitSettled();
    expect(voice.replies()).toEqual([
      { kind: "final", text: "Computer Use stopped.", failed: true },
    ]);
    expect(voice.answers()).toEqual([]);
  } finally {
    tasks.removeTask(ref.taskId);
  }
});

test("a failed task without assistant text reports the safe failure reason once", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch());
  await voice.endLaunchTurn();
  await voice.read();

  voice.write(outcome("failed", taskId, callId, "model_stopped"));
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([
    { kind: "final", text: "Computer Use failed: The model could not continue.", failed: true },
  ]);
  expect(voice.answers()).toEqual([]);
});

test("a chained retry inside the completion turn keeps the same spoken request open until finished", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch("cu_first", "call_1"));
  await voice.endLaunchTurn();
  await voice.read();
  expect(voice.replies()).toEqual([]);

  voice.setRunning(true);
  voice.write(
    outcome("failed", "cu_first", "call_1", "model_stopped"),
    ...launch("cu_second", "call_2"),
    says("Retrying in Chrome"),
  );
  await voice.read();
  voice.setRunning(false);
  await voice.read();
  expect(voice.replies()).toEqual([]);

  voice.setRunning(true);
  voice.write(outcome("completed", "cu_second", "call_2"), says("Opened Example Domain."));
  await voice.read();
  voice.setRunning(false);
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([{ kind: "final", text: "Opened Example Domain." }]);
  expect(voice.answers()).toEqual([]);
});

test("a task finishing before the spoken turn closes replies with the turn's answer", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch(), outcome("completed"), says("Found two orders."));
  await voice.read();
  await voice.endLaunchTurn();
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([{ kind: "final", text: "Found two orders." }]);
  expect(voice.answers()).toEqual([]);
});

test("a different task or tool call cannot resolve the spoken delegation", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch(), outcome("completed", "cu_other"), outcome("failed", taskId, "other"));
  await voice.endLaunchTurn();
  await voice.read();
  expect(voice.replies()).toEqual([]);
  expect(voice.answers()).toEqual([]);

  voice.write(outcome("failed"));
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([{ kind: "final", text: "Computer Use failed.", failed: true }]);
  expect(voice.answers()).toEqual([]);
});

test("a spoken status check cannot claim another task's running receipt", async () => {
  await using voice = await spokenTurn();
  voice.write(
    {
      type: "tool_call",
      ts,
      tool_name: "ComputerUse",
      args: { action: "status", taskId },
      call_id: callId,
    },
    {
      type: "tool_result",
      ts,
      call_id: callId,
      result: JSON.stringify({ taskId, state: "running" }),
      is_error: false,
    },
    says("Still running."),
  );
  await voice.endLaunchTurn();
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([{ kind: "final", text: "Still running." }]);
});

test("a completion delivered during a separate typed turn preserves that turn's answer", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch());
  await voice.endLaunchTurn();
  await voice.read();
  voice.write(
    { type: "user_message", ts, content: "Count files" },
    outcome("completed"),
    says("Two files."),
  );
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([{ kind: "final", text: "Computer Use completed." }]);
  expect(voice.answers()).toEqual([{ kind: "answer", text: "Two files." }]);
});

test("cancelling from the voice while Computer Use runs stops the window task and settles once", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch());
  await voice.endLaunchTurn();
  await voice.read();
  expect(voice.replies()).toEqual([]);

  voice.provider.listener?.onSignal({ kind: "cancelWork", requestIds: [requestId] });
  await voice.waitSettled();
  expect(voice.windowStops()).toBe(1);
  expect(voice.stops()).toBe(0);
  expect(voice.replies()).toEqual([{ kind: "final", text: WORK_CANCELLED, failed: true }]);

  voice.write(outcome("killed"), says("duplicate"));
  await voice.read();
  expect(voice.answers()).toEqual([]);
});

test("a spoken steer while Computer Use runs answers on its own while the task request waits for the final result", async () => {
  await using voice = await spokenTurn();
  voice.write(...launch());
  await voice.endLaunchTurn();
  await voice.read();
  expect(voice.replies()).toEqual([]);

  voice.provider.work("steer-1", "Switch to VS Code instead");
  await voice.read();
  voice.write(
    {
      type: "tool_call",
      ts,
      tool_name: "ComputerUse",
      args: { action: "steer", taskId, instruction: "Switch to VS Code" },
      call_id: "steer-call",
    },
    {
      type: "tool_result",
      ts,
      call_id: "steer-call",
      result: JSON.stringify({ taskId, state: "running" }),
      is_error: false,
    },
    says("Redirected to VS Code."),
  );
  await voice.endLaunchTurn();
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies("steer-1")).toEqual([{ kind: "final", text: "Redirected to VS Code." }]);
  expect(voice.replies()).toEqual([]);

  voice.resetSettled();
  voice.setRunning(true);
  voice.write(outcome("completed"), says("VS Code window title is sample-app."));
  await voice.read();
  voice.setRunning(false);
  await voice.read();
  await voice.waitSettled();
  expect(voice.replies()).toEqual([{ kind: "final", text: "VS Code window title is sample-app." }]);
  expect(voice.answers()).toEqual([]);
});

test.skipIf(process.platform !== "darwin")(
  "queueSpokenTurnReminder names the active Computer Use task for steer or stop",
  async () => {
    const runtime = getRuntimeKind();
    const sessionId = "spoken-reminder-window";
    const terminal = mountPermissionPrompt(() => {});
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    try {
      setRuntimeKind("interactive");
      enableComputerUse(sessionId);
      const activation = computerUseSignal(sessionId);
      if (!activation) throw new Error("Missing activation");
      const call = {
        id: crypto.randomUUID(),
        name: "ComputerUse",
        input: { action: "run", goal: "Check screen" },
      };
      bindWindowCall(call, { sessionId, activation, rule: async () => null });
      const receipt = await localWindowTurn.run({ sessionId, record() {} }, () =>
        manageWindow(
          call,
          {
            sessionId,
            cwd: "/fixture",
            provider: "codex",
            model: "fixture",
            permissionMode: "default",
            effort: null,
          },
          {
            async routes() {
              return {
                engine: "realtime",
                executor: { route: { provider: "codex", model: "sd-fast" }, validate() {} },
              };
            },
            async native() {
              return { acted: true };
            },
            async request() {
              return "";
            },
            async realtime() {
              started.resolve();
              await hold.promise;
              return "completed";
            },
          },
        ),
      );
      await started.promise;
      const { taskId: activeId } = JSON.parse(String(receipt.content)) as { taskId: string };
      queueSpokenTurnReminder(sessionId);
      const entries = peekPreTurnMetaEntries(sessionId);
      expect(
        entries.some(
          (entry) =>
            entry.kind === "text" && entry.text.includes(activeId) && entry.text.includes("steer"),
        ),
      ).toBe(true);
    } finally {
      const active = activeWindowTask(sessionId);
      if (active) tasks.removeTask(active.taskId);
      hold.resolve();
      discardMetaMessages(sessionId);
      terminal.unmount();
      disableComputerUse(sessionId);
      emitQueue.cancel((item) => item.sessionId === sessionId, "clear");
      setRuntimeKind(runtime);
    }
  },
);
