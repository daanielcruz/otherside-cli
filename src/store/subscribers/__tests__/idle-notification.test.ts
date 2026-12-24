import { describe, expect, spyOn, test } from "bun:test";
import * as wakeup from "@/engine/background/loop/dynamic.ts";
import * as background from "@/engine/background/tasks/background.ts";
import * as workflows from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import * as questions from "@/kernel/channels/ask.ts";
import * as permissions from "@/kernel/channels/permission.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import * as config from "@/kernel/config/resolver.ts";
import * as interaction from "@/kernel/std/state/interaction-clock.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { overlayStore } from "@/store/overlay-stack/index.ts";
import { submittedPromptCountRef } from "@/store/turn-run/index.ts";
import * as terminal from "@/terminal-runtime";
import {
  armIdleNotification,
  DEFAULT_IDLE_NOTIFICATION_DELAY_MS,
  startIdleNotificationSubscriber,
} from "../idle-notification.ts";

function fixture() {
  const state = {
    busy: false,
    dialog: false,
    interaction: 100,
    now: 60100,
    notified: 0,
    scheduled: 0,
    cancelled: false,
  };
  let callback = () => {};
  const options = {
    completedAt: 100,
    hasSubmitted: true,
    delayMs: DEFAULT_IDLE_NOTIFICATION_DELAY_MS,
    now: () => state.now,
    isBusy: () => state.busy,
    hasDialog: () => state.dialog,
    lastInteraction: () => state.interaction,
    notify: () => {
      state.notified++;
    },
    schedule: (run: () => void, delay: number) => {
      callback = run;
      state.scheduled = delay;
      return () => {
        state.cancelled = true;
        callback = () => {};
      };
    },
  };
  return { state, options, fire: () => callback() };
}

test.each([
  false,
  true,
])("idle subscriber ignores busy handoffs and waits for workflow=%s", async (workflowRunning) => {
  const workflow: WorkflowTaskLifecycle = {
    id: "fixture-workflow",
    type: "local_workflow",
    status: workflowRunning ? "running" : "paused",
    parentToolCallId: "fixture-call",
    workflowRunId: "fixture-run",
    cwd: ".",
    sessionId: "fixture-session",
    workflowName: "fixture",
    description: "Fixture workflow",
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 1,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: Date.now(),
    abortController: new AbortController(),
  };
  const list = spyOn(workflows, "listWorkflowTasks").mockReturnValue([workflow]);
  let workflowChanged = () => {};
  const subscribe = spyOn(workflows, "subscribeWorkflowTasks").mockImplementation((listener) => {
    workflowChanged = listener;
    return () => {};
  });
  const initial = appStore.getState();
  const submitted = submittedPromptCountRef.current;
  const settings = spyOn(config, "resolveConfig").mockReturnValue({
    ...DEFAULT_CONFIG,
    messageIdleNotifThresholdMs: 0,
  });
  const notify = spyOn(terminal, "sendNotification").mockResolvedValue();
  const gates = [
    spyOn(interaction, "lastInteractionTime").mockReturnValue(0),
    spyOn(background, "listRunning").mockReturnValue([]),
    spyOn(wakeup, "hasPendingLoopWakeup").mockReturnValue(false),
    spyOn(questions, "peek").mockReturnValue(null),
    spyOn(permissions, "peek").mockReturnValue(null),
    spyOn(overlayStore, "getState").mockReturnValue({
      ...overlayStore.getState(),
      openStack: [],
    }),
  ];
  appStore.setState((state) => ({
    ...state,
    view: { ...state.view, busy: false, queryCompletedAt: 0 },
  }));
  submittedPromptCountRef.current = 1;
  const stop = startIdleNotificationSubscriber();
  try {
    dispatch({ type: "view/setBusy", busy: true });
    dispatch({ type: "view/setBusy", busy: false });
    await Bun.sleep(10);
    expect(notify).not.toHaveBeenCalled();

    dispatch({ type: "view/setBusy", busy: true });
    dispatch({ type: "view/queryCompleted", at: Date.now() });
    dispatch({ type: "view/setBusy", busy: false });
    await Bun.sleep(10);
    if (workflowRunning) {
      expect(notify).not.toHaveBeenCalled();
      workflow.status = "completed";
      workflowChanged();
      await Bun.sleep(10);
    }
    expect(notify).toHaveBeenCalledTimes(1);

    dispatch({ type: "view/setBusy", busy: true });
    dispatch({ type: "view/setBusy", busy: false });
    await Bun.sleep(10);
    expect(notify).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    list.mockRestore();
    subscribe.mockRestore();
    settings.mockRestore();
    notify.mockRestore();
    for (const gate of gates) gate.mockRestore();
    submittedPromptCountRef.current = submitted;
    appStore.setState(() => initial);
  }
});

describe("idle notification timer", () => {
  test("waits 60 seconds after a completed submitted turn", () => {
    const f = fixture();
    armIdleNotification(f.options);
    expect(f.state.scheduled).toBe(60000);
    f.state.now = 60099;
    f.fire();
    expect(f.state.notified).toBe(0);
    f.state.now = 60100;
    f.fire();
    expect(f.state.notified).toBe(1);
  });
  test.each(["first submit", "no completion", "busy"])("does not arm before %s", (guard) => {
    const f = fixture();
    if (guard === "first submit") f.options.hasSubmitted = false;
    if (guard === "no completion") f.options.completedAt = 0;
    if (guard === "busy") f.state.busy = true;
    armIdleNotification(f.options);
    expect(f.state.scheduled).toBe(0);
    f.fire();
    expect(f.state.notified).toBe(0);
  });
  test.each(["dialog", "interaction", "busy"])("rechecks live %s at expiry", (guard) => {
    const f = fixture();
    armIdleNotification(f.options);
    if (guard === "dialog") f.state.dialog = true;
    if (guard === "interaction") f.state.interaction = 101;
    if (guard === "busy") f.state.busy = true;
    f.fire();
    expect(f.state.notified).toBe(0);
  });
  test("suppresses a pending loop wakeup", () => {
    const f = fixture();
    armIdleNotification({ ...f.options, hasPendingWakeup: () => true });
    f.fire();
    expect(f.state.notified).toBe(0);
  });
  test("waits for running agents then rearms and releases its subscription", () => {
    const f = fixture();
    let running = true;
    let changed = () => {};
    let released = 0;
    const cancel = armIdleNotification({
      ...f.options,
      hasBackgroundWork: () => running,
      onBackgroundChange: (listener) => {
        changed = listener;
        return () => {
          released++;
        };
      },
    });
    f.fire();
    expect(f.state.notified).toBe(0);
    running = false;
    changed();
    expect(released).toBe(1);
    f.fire();
    expect(f.state.notified).toBe(1);
    f.fire();
    expect(f.state.notified).toBe(1);
    cancel();
  });
  test("uses the configured delay and cancels on teardown", () => {
    const f = fixture();
    f.options.delayMs = 120000;
    const cancel = armIdleNotification(f.options);
    expect(f.state.scheduled).toBe(120000);
    cancel();
    f.fire();
    expect(f.state.cancelled).toBe(true);
    expect(f.state.notified).toBe(0);
  });
});
