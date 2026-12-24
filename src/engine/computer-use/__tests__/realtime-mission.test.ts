import { expect, test } from "bun:test";
import * as tasks from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { mountPermissionPrompt, PermissionResults, peek } from "@/kernel/channels/permission.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { bindWindowCall, localWindowTurn } from "../access.ts";
import { WindowFailure } from "../controller.ts";
import { isWindowTaskContinuation, manageWindow, stopWindowTask } from "../mission.ts";
import type { RealtimeDriver } from "../realtime-engine.ts";
import { computerUseSignal, disableComputerUse, enableComputerUse } from "../session.ts";

const sessionId = "realtime-fixture";
type RealtimeTask = Omit<RealtimeDriver, "watchFrames" | "createSession" | "createPeer">;

async function runRealtimeMission(realtime: (task: RealtimeTask) => Promise<"completed">) {
  const runtime = getRuntimeKind();
  const objective = { action: "run", goal: "Save the draft", constraints: ["Never send"] };
  const call = { id: crypto.randomUUID(), name: "ComputerUse", input: objective };
  const approvals: unknown[] = [];
  let plannerCalls = 0;
  const done = Promise.withResolvers<tasks.BackgroundTask>();
  const unsubscribe = tasks.subscribeCompletion((task) => {
    if (task.parentToolCallId === call.id) done.resolve(task);
  });
  const terminal = mountPermissionPrompt(() => {
    const pending = peek();
    if (pending?.sessionId !== sessionId || pending.toolName !== call.name) return;
    approvals.push(pending.input);
    terminal.answer(pending.id, PermissionResults.allow());
  });
  try {
    setRuntimeKind("interactive");
    enableComputerUse(sessionId);
    const activation = computerUseSignal(sessionId);
    if (!activation) throw new Error("Missing fixture activation");
    bindWindowCall(call, { sessionId, activation, rule: async () => null });
    const result = await localWindowTurn.run({ sessionId, record() {} }, () =>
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
            plannerCalls++;
            return "";
          },
          realtime,
        },
      ),
    );
    expect(result.is_error).toBeUndefined();
    const task = await done.promise;
    tasks.removeTask(task.id);
    const notices = emitQueue.peek().filter((item) => item.sessionId === sessionId);
    expect(notices).toHaveLength(1);
    return { task, approvals, plannerCalls };
  } finally {
    unsubscribe();
    terminal.unmount();
    disableComputerUse(sessionId);
    emitQueue.cancel((item) => item.sessionId === sessionId, "Fixture ended");
    setRuntimeKind(runtime);
  }
}

test.skipIf(process.platform !== "darwin")(
  "a realtime mission starts on the realtime engine without another approval",
  async () => {
    const received: RealtimeTask[] = [];
    const { task, approvals, plannerCalls } = await runRealtimeMission(async (driver) => {
      received.push(driver);
      driver.progress.actions = 3;
      driver.progress.confirmed = 3;
      driver.progress.summary = "The service ended the task.";
      return "completed";
    });
    expect(approvals).toHaveLength(0);
    expect(plannerCalls).toBe(0);
    expect(received.map(({ objective }) => objective)).toEqual([
      { action: "run", goal: "Save the draft", constraints: ["Never send"] },
    ]);
    expect(task.status).toBe("completed");
    expect(String(task.result?.content)).toStartWith("Computer Use: completed.");
    expect(String(task.result?.content)).toContain("3 actions sent");
  },
);

test.skipIf(process.platform !== "darwin")(
  "a failed realtime session completes the task as an error",
  async () => {
    const { task } = await runRealtimeMission(async () => {
      throw new WindowFailure("realtime_refused");
    });
    expect(task.result?.isError).toBe(true);
    expect(String(task.result?.content)).toContain("[realtime_refused]");
  },
);

test.skipIf(process.platform !== "darwin")(
  "isWindowTaskContinuation allows completed/failed task resumes for the active activation only",
  async () => {
    const runtime = getRuntimeKind();
    const id = "continuation-fixture";
    const terminal = mountPermissionPrompt(() => {});
    const runTask = async (
      behavior: (driver: RealtimeTask) => Promise<"completed">,
      onRunning?: (task: tasks.BackgroundTask) => void,
    ) => {
      const call = {
        id: crypto.randomUUID(),
        name: "ComputerUse",
        input: { action: "run", goal: "Check screen" },
      };
      const activation = computerUseSignal(id);
      if (!activation) throw new Error("Missing activation");
      bindWindowCall(call, { sessionId: id, activation, rule: async () => null });
      const done = Promise.withResolvers<tasks.BackgroundTask>();
      const unsubscribe = tasks.subscribeCompletion((task) => {
        if (task.parentToolCallId === call.id) done.resolve(task);
      });
      try {
        const receipt = await localWindowTurn.run({ sessionId: id, record() {} }, () =>
          manageWindow(
            call,
            {
              sessionId: id,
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
              realtime: behavior,
            },
          ),
        );
        expect(receipt.is_error).toBeUndefined();
        if (onRunning) {
          const active = tasks.listRunning().find((task) => task.parentToolCallId === call.id);
          if (active) onRunning(active);
        }
        const task = await done.promise;
        tasks.removeTask(task.id);
        return task;
      } finally {
        unsubscribe();
      }
    };
    try {
      setRuntimeKind("interactive");
      enableComputerUse(id);

      // Failed task notification from the active activation allows continuation.
      await runTask(async () => {
        throw new WindowFailure("model_stopped");
      });
      expect(isWindowTaskContinuation(id)).toBe(true);

      // A scheduled prompt alongside the notification blocks continuation (fail-closed).
      emitQueue.emit({
        class: "idle_prompt",
        target: "both",
        sessionId: id,
        payload: { kind: "user_interrupt_message", text: "cron tick", scheduledFire: "task" },
      });
      expect(isWindowTaskContinuation(id)).toBe(false);
      emitQueue.cancel((item) => item.class === "idle_prompt" && item.sessionId === id, "clear");
      expect(isWindowTaskContinuation(id)).toBe(true);

      // A non-Computer-Use notification alongside it also blocks continuation.
      emitQueue.emit({
        class: "deferred_output",
        target: "both",
        sessionId: id,
        payload: {
          kind: "task_notification_xml",
          text: "<task-notification><task-id>b_shell1</task-id><status>completed</status></task-notification>",
        },
      });
      expect(isWindowTaskContinuation(id)).toBe(false);
      emitQueue.cancel((item) => item.sessionId === id, "clear");

      // Re-enabling Computer Use starts a new activation, so older task notifications are rejected.
      await runTask(async () => "completed");
      expect(isWindowTaskContinuation(id)).toBe(true);
      disableComputerUse(id);
      enableComputerUse(id);
      expect(isWindowTaskContinuation(id)).toBe(false);
      emitQueue.cancel((item) => item.sessionId === id, "clear");

      // A user-stopped (killed) task must not authorize automatic retry.
      const started = Promise.withResolvers<void>();
      await runTask(
        async (driver) => {
          started.resolve();
          await new Promise<void>((_, reject) =>
            driver.signal.addEventListener("abort", () => reject(new WindowFailure("cancelled")), {
              once: true,
            }),
          );
          return "completed";
        },
        () => {
          void started.promise.then(() => stopWindowTask(id));
        },
      );
      expect(isWindowTaskContinuation(id)).toBe(false);
    } finally {
      terminal.unmount();
      disableComputerUse(id);
      emitQueue.cancel((item) => item.sessionId === id, "clear");
      setRuntimeKind(runtime);
    }
  },
);
