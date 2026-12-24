import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { emitQueue, fireNotificationHook } from "@/engine/queue/emit.ts";
import { bindNotificationStore } from "@/engine/session/notification-store.ts";
import { sessionsRootForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { NotificationCtx } from "@/kernel/hooks/events.ts";

beforeEach(() => {
  emitQueue._resetForTests();
});

afterEach(() => {
  emitQueue._resetForTests();
});

describe("emitQueue.takeForOwner", () => {
  it("consumes only inventory items of the given owner", () => {
    const release = emitQueue.registerOwner("fork_x");
    emitQueue.emitForCompletion({
      class: "deferred_output",
      ownerId: "fork_x",
      isSubagentOwned: true,
      payload: { kind: "task_notification_xml", text: "<task-id>t1</task-id>" },
      autoTurn: false,
    });
    emitQueue.emitForCompletion({
      class: "deferred_output",
      ownerId: undefined,
      isSubagentOwned: false,
      payload: { kind: "task_notification_xml", text: "<task-id>t2</task-id>" },
      autoTurn: true,
    });

    const taken = emitQueue.takeForOwner("fork_x");
    expect(taken.length).toBe(1);
    const payload = taken[0]?.payload;
    if (payload?.kind !== "task_notification_xml") throw new Error("wrong payload kind");
    expect(payload.text).toContain("t1");

    expect(emitQueue.takeForOwner("fork_x").length).toBe(0);
    expect(emitQueue.peek({ class: "deferred_output" }).length).toBe(1);
    release();
  });

  it("notifies the owner lifecycle after consuming replay keys", () => {
    const lifecycle: string[] = [];
    const release = emitQueue.registerOwner("fork_x", {
      onInventoryConsumed: (replayKeys) => {
        lifecycle.push(...replayKeys);
        expect(emitQueue.peek({ ownerId: "fork_x" })).toEqual([]);
      },
    });
    emitQueue.emitForCompletion({
      class: "deferred_output",
      ownerId: "fork_x",
      isSubagentOwned: true,
      payload: { kind: "task_notification_xml", text: "done" },
      replayKey: "bg:child:0",
    });

    expect(emitQueue.takeForOwner("fork_x")).toHaveLength(1);
    expect(lifecycle).toEqual(["bg:child:0"]);
    release();
  });

  it("reports the replay keys promoted when an owner exits", () => {
    let promotedReplayKeys: readonly string[] | undefined;
    const release = emitQueue.registerOwner("fork_x", {
      onOwnerRelease: (disposition) => {
        promotedReplayKeys = disposition.promotedReplayKeys;
        expect(emitQueue.peek().find((item) => item.replayKey === "bg:child:0")?.target).toBe(
          "both",
        );
      },
    });
    emitQueue.emitForCompletion({
      class: "deferred_output",
      ownerId: "fork_x",
      isSubagentOwned: true,
      payload: { kind: "task_notification_xml", text: "promote" },
      replayKey: "bg:child:0",
    });
    emitQueue.emitForCompletion({
      class: "urgent_output",
      ownerId: "fork_x",
      isSubagentOwned: true,
      payload: { kind: "tool_result", toolUseId: "keep", content: "keep" },
    });

    release();

    expect(promotedReplayKeys).toEqual(["bg:child:0"]);
    const [remaining] = emitQueue.peek({ class: "urgent_output" });
    expect(remaining?.target).toBe("both");
    expect(emitQueue.peek().some((item) => item.replayKey === "bg:child:0")).toBe(true);
  });
});

describe("session-bound completions", () => {
  it.each([
    "turn_start",
    "mid_turn",
    "tool_loop_end",
  ] as const)("%s delivers shared items but leaves another session's work queued", (boundary) => {
    const addressed = emitQueue.emitForCompletion({
      class: "deferred_output",
      sessionId: "first",
      ownerId: undefined,
      isSubagentOwned: false,
      payload: { kind: "task_notification_xml", text: "first only" },
    });
    expect(emitQueue.hasPendingAutoTurn("first")).toBe(true);
    expect(emitQueue.hasPendingAutoTurn("second")).toBe(false);
    const shared = emitQueue.emit({
      class: "urgent_output",
      target: "both",
      payload: { kind: "task_notification_xml", text: "shared" },
    });
    expect(emitQueue.hasPendingAutoTurn("second")).toBe(true);
    expect(emitQueue.drainForBoundary(boundary, "second").consumedIds).toEqual([shared]);
    expect(emitQueue.hasPendingAutoTurn("second")).toBe(false);
    expect(emitQueue.drainForBoundary(boundary, "first").consumedIds).toEqual([addressed]);
    expect(emitQueue.hasPendingAutoTurn()).toBe(false);
  });

  it("replays an unaddressed record only in its own session without rewriting acceptance", () => {
    const session = new Session(crypto.randomUUID());
    const close = bindNotificationStore(session);
    emitQueue.emit({
      class: "deferred_output",
      target: "both",
      payload: { kind: "task_notification_xml", text: "saved answer" },
      replayKey: "saved-answer",
    });
    const notificationId = emitQueue.peek()[0]?.notificationId;
    if (!notificationId) throw new Error("missing notification identity");
    close();
    const path = join(
      sessionsRootForCwd(session.storageCwd),
      session.id,
      "queued-notifications.jsonl",
    );
    const saved = readFileSync(path, "utf8");
    expect(saved).not.toContain("sessionId");
    for (let attempt = 0; attempt < 2; attempt++) {
      const unbind = bindNotificationStore(session);
      expect(emitQueue.hasPendingAutoTurn("other")).toBe(false);
      expect(emitQueue.drainForBoundary("turn_start", "other").notifications).toEqual([]);
      expect(emitQueue.drainForBoundary("turn_start", session.id).notifications).toEqual([
        { notificationId, text: "saved answer" },
      ]);
      unbind();
    }
    expect(readFileSync(path, "utf8")).toBe(saved);
  });

  it("closes and replays only the addressed store even when two sessions reuse a replay key", () => {
    const first = new Session(crypto.randomUUID());
    const second = new Session(crypto.randomUUID());
    const closeFirst = bindNotificationStore(first);
    const closeSecond = bindNotificationStore(second);
    for (const session of [first, second]) {
      emitQueue.emitForCompletion({
        class: "deferred_output",
        sessionId: session.id,
        ownerId: undefined,
        isSubagentOwned: false,
        payload: { kind: "task_notification_xml", text: session.id },
        replayKey: "shared-key",
      });
    }
    closeFirst();
    expect(emitQueue.peek().map((item) => item.sessionId)).toEqual([second.id]);
    closeSecond();
    expect(emitQueue.peek()).toEqual([]);
    for (const session of [second, first]) {
      const close = bindNotificationStore(session);
      expect(emitQueue.peek()).toMatchObject([
        {
          sessionId: session.id,
          payload: { text: session.id },
          notificationId: expect.any(String),
        },
      ]);
      close();
    }
  });

  it("promotes a fork's inventory only to its session's store and turn", () => {
    const accepted: string[] = [];
    const closeFirst = emitQueue.registerNotificationPersistence("first", () =>
      accepted.push("first"),
    );
    const closeSecond = emitQueue.registerNotificationPersistence("second", () =>
      accepted.push("second"),
    );
    const release = emitQueue.registerOwner("fork");
    const id = emitQueue.emitForCompletion({
      class: "deferred_output",
      sessionId: "first",
      ownerId: "fork",
      isSubagentOwned: true,
      payload: { kind: "task_notification_xml", text: "answer" },
    });
    expect(accepted).toEqual([]);
    expect(emitQueue.hasPendingAutoTurn("first")).toBe(false);
    release();
    expect(accepted).toEqual(["first"]);
    expect(emitQueue.setTurnActive(true, "second")?.consumedIds).toEqual([]);
    emitQueue.setTurnActive(false);
    expect(emitQueue.setTurnActive(true, "first")?.consumedIds).toEqual([id]);
    emitQueue.setTurnActive(false);
    closeFirst();
    closeSecond();
  });
});

describe("emitQueue.drainForBoundary", () => {
  it("returns an empty result and skips listeners when no items are queued", () => {
    const calls: string[] = [];
    const unsubscribe = emitQueue.onDrain((_result, boundary) => calls.push(boundary));

    const result = emitQueue.drainForBoundary("turn_start");
    unsubscribe();

    expect(result).toEqual({
      llmBlocks: [],
      transcriptEntries: [],
      consumedIds: [],
      notifications: [],
    });
    expect(calls).toEqual([]);
  });

  it("does not re-enqueue consumed sticky replay keys until the next active turn", () => {
    const firstId = emitQueue.emit({
      class: "urgent_output",
      target: "llm_request",
      payload: {
        kind: "task_notification_xml",
        text: "<task-notification>one</task-notification>",
      },
      replayKey: "rk_1",
      sticky: true,
    });

    const firstDrain = emitQueue.drainForBoundary("tool_loop_end");
    expect(firstDrain.consumedIds).toEqual([firstId]);

    emitQueue.emit({
      class: "urgent_output",
      target: "llm_request",
      payload: {
        kind: "task_notification_xml",
        text: "<task-notification>two</task-notification>",
      },
      replayKey: "rk_1",
      sticky: true,
    });
    expect(emitQueue.peek()).toEqual([]);

    emitQueue.setTurnActive(true);
    const secondId = emitQueue.emit({
      class: "urgent_output",
      target: "llm_request",
      payload: {
        kind: "task_notification_xml",
        text: "<task-notification>next turn</task-notification>",
      },
      replayKey: "rk_1",
      sticky: true,
    });

    expect(emitQueue.peek().map((item) => item.id)).toEqual([secondId]);
  });

  it("drains an interrupt ahead of urgent and deferred output at the mid-turn boundary", () => {
    const interruptId = emitQueue.emit({
      class: "interrupt_bash",
      target: "llm_request",
      payload: { kind: "tool_result_interrupt", toolUseId: "t1", content: "please pause" },
    });
    const urgentId = emitQueue.emit({
      class: "urgent_output",
      target: "llm_request",
      payload: {
        kind: "task_notification_xml",
        text: "<task-notification>urgent</task-notification>",
      },
    });
    const deferredId = emitQueue.emit({
      class: "deferred_output",
      target: "llm_request",
      payload: {
        kind: "task_notification_xml",
        text: "<task-notification>deferred</task-notification>",
      },
    });

    const midTurn = emitQueue.drainForBoundary("mid_turn");
    expect(midTurn.consumedIds).toEqual([interruptId, urgentId, deferredId]);
    expect(emitQueue.peek()).toEqual([]);

    const loopEnd = emitQueue.drainForBoundary("tool_loop_end");
    expect(loopEnd.consumedIds).toEqual([]);
  });
});

describe("emitQueue notification hooks", () => {
  function recordNotifications(): NotificationCtx[] {
    const recorded: NotificationCtx[] = [];
    emitQueue._setNotificationRunnerForTests((ctx) => recorded.push(ctx));
    return recorded;
  }

  it.each([
    ["a finished background agent", "deferred_output", 'Agent "sync" completed'],
    ["a failed background agent", "deferred_output", 'Agent "sync" failed'],
    ["a finished background shell", "deferred_output", 'Background command "build" completed'],
    ["a finished workflow", "urgent_output", 'Workflow "review" completed'],
    [
      "the stall watchdog",
      "urgent_output",
      'Background command "build" appears to be waiting for interactive input',
    ],
  ] as const)("a task notice from %s wakes the turn without a Notification event", (_source, klass, summary) => {
    const recorded = recordNotifications();
    const text = `<task-notification><summary>${summary}</summary></task-notification>`;

    emitQueue.emitForCompletion({
      class: klass,
      ownerId: undefined,
      isSubagentOwned: false,
      payload: { kind: "task_notification_xml", text, summary },
      autoTurn: true,
    });
    expect(emitQueue.hasPendingAutoTurn()).toBe(true);
    expect(recorded).toEqual([]);

    const result = emitQueue.drainForBoundary("turn_start");
    emitQueue.drainForBoundary("turn_start");

    expect(result.notifications).toEqual([{ text }]);
    expect(recorded).toEqual([]);
  });

  it("never calls the notification sender while draining failed task notices", () => {
    let calls = 0;
    emitQueue._setNotificationRunnerForTests(() => {
      calls += 1;
      throw new Error("notification failed");
    });
    const text = "<task-notification><summary>failed</summary></task-notification>";

    emitQueue.emitForCompletion({
      class: "urgent_output",
      ownerId: undefined,
      isSubagentOwned: false,
      payload: {
        kind: "task_notification_xml",
        text,
        summary: 'Agent "sync" failed',
        isError: true,
      },
      autoTurn: true,
    });

    const result = emitQueue.drainForBoundary("turn_start");

    expect(calls).toBe(0);
    expect(result.consumedIds).toHaveLength(1);
    expect(result.notifications).toEqual([{ text }]);
    expect(emitQueue.peek()).toEqual([]);
  });

  it("fireNotificationHook alerts the terminal through the configured sender and swallows errors", () => {
    const recorded = recordNotifications();

    const ctx: NotificationCtx = {
      hook_event_name: "Notification",
      message: "Otherside needs your permission to use Bash",
      notification_type: "permission_prompt",
    };
    fireNotificationHook(ctx);
    expect(recorded).toEqual([ctx]);

    emitQueue._setNotificationRunnerForTests(() => {
      throw new Error("boom");
    });
    expect(() => fireNotificationHook(ctx)).not.toThrow();
  });
});
