import { afterEach, expect, it } from "bun:test";
import { emitQueue } from "@/engine/queue/emit.ts";
import { Agent } from "@/engine/queue/index.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { Session } from "@/engine/session/record/state.ts";
import type { ErrorMeta } from "@/engine/transport/error-meta.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { createAutoClearDispatch } from "@/kernel/std/state/auto-clear-dispatch.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { runSubmittedTurnRef } from "@/store/turn-run/index.ts";
import { createRequestBackgroundResume } from "@/ui/app/dispatch/background-resume.ts";
import { activateStringViewBackgroundCompletions } from "@/ui/app/dispatch/string-view-background-completions.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import { readFixtureScreening } from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";

const originalRun = runSubmittedTurnRef.current;
afterEach(() => {
  queueActions.clear();
  runSubmittedTurnRef.current = originalRun;
});

it("does not start or rearm an empty turn after switching away from the notified session", () => {
  const first = crypto.randomUUID();
  const session = new Session(first);
  const broker = {
    read: () => {
      throw new Error("no queued input");
    },
    dispatch: () => {},
  };
  const agent = new Agent({ session, broker, config: DEFAULT_CONFIG });
  const timers: (() => void)[] = [];
  const turns: string[] = [];
  runSubmittedTurnRef.current = async () => {
    turns.push(session.id);
  };
  const wake = createRequestBackgroundResume({
    broker,
    agent,
    getBgTasksOpen: () => false,
    turnGuard: new TurnGuard(),
    setTranscript: () => {},
    showDismissibleError: () => {},
    postTurnDrain: createPostTurnDrain(readFixtureScreening),
    autoResumeDispatch: createAutoClearDispatch({
      holdMs: 0,
      scheduler: (fire) => {
        timers.push(fire);
        return () => {};
      },
    }),
  });
  const requested: string[] = [];
  const deactivate = activateStringViewBackgroundCompletions({
    session,
    requestRepaint: () => {},
    requestBackgroundResume: () => {
      requested.push(session.id);
      wake();
    },
    isTurnBusy: () => false,
    listBackgroundTasks: () => [],
  });
  const notify = () =>
    emitQueue.emit({
      class: "deferred_output",
      sessionId: first,
      target: "both",
      payload: { kind: "task_notification_xml", text: "helper answer" },
      replayKey: "fixture-answer",
    });
  try {
    notify();
    expect(timers).toHaveLength(1);
    session.id = crypto.randomUUID();
    agent.rebindSessionIdentity();
    notify();
    timers[0]?.();
    expect(turns).toEqual([]);
    wake();
    expect(requested).toEqual([first]);
    expect(timers).toHaveLength(1);
    expect(emitQueue.drainForBoundary("turn_start", session.id).consumedIds).toEqual([]);
    session.id = first;
    agent.rebindSessionIdentity();
    timers[1]?.();
    expect(turns).toEqual([first]);
    expect(emitQueue.drainForBoundary("turn_start", first).notifications).toHaveLength(1);
  } finally {
    deactivate();
    agent.dispose();
  }
});

it("does not acknowledge queued input when a concurrent dispatcher wins before the wake fires", async () => {
  const guard = new TurnGuard();
  let fire = (): void => {};
  const timer = createAutoClearDispatch({
    holdMs: 0,
    scheduler: (callback) => {
      fire = callback;
      return () => {};
    },
  });
  const selected = createPostTurnDrain(readFixtureScreening);
  let selections = 0;
  let calls = 0;
  queueActions.push({ id: "q", text: "recover me", expanded: "recover me" });
  runSubmittedTurnRef.current = async () => {
    calls += 1;
  };
  const wake = createRequestBackgroundResume({
    broker: {
      read: () => ({
        provider: "anthropic",
        model: "fixture",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      }),
    },
    agent: {
      deps: { config: DEFAULT_CONFIG, session: { id: "fixture" } },
      injections: { peek: () => [] },
    } as never,
    getBgTasksOpen: () => false,
    turnGuard: guard,
    setTranscript: () => {},
    showDismissibleError: () => {},
    postTurnDrain: () => {
      selections += 1;
      return selected();
    },
    autoResumeDispatch: timer,
  });
  wake();
  const ticket = guard.reserve()!;
  fire();
  expect([selections, calls]).toEqual([0, 0]);
  expect(getQueueMessages().map((entry) => entry.id)).toEqual(["q"]);
  expect(guard.owns(ticket)).toBe(true);
});

/** Rejections nobody handled while `work` ran and the event loop settled after it. */
async function unhandledRejectionsDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", record);
  try {
    await work();
    await Bun.sleep(20);
  } finally {
    process.off("unhandledRejection", record);
  }
  return unhandled;
}

it("shows a failure a woken batch hits after acceptance instead of leaving it unhandled", async () => {
  const guard = new TurnGuard();
  let fire = (): void => {};
  const shown: ErrorMeta[] = [];
  queueActions.push({ id: "q", text: "accepted then failed", expanded: "accepted then failed" });
  runSubmittedTurnRef.current = async (_text, opts) => {
    if (!opts?.canAccept?.()) return;
    guard.begin(opts.reservation);
    opts.onAccepted?.();
    throw new Error("fixture failure after acceptance");
  };
  const wake = createRequestBackgroundResume({
    broker: {
      read: () => ({
        provider: "anthropic",
        model: "fixture",
        effort: "high",
        fastMode: false,
        permissionMode: "default",
        multiProvider: false,
      }),
    },
    agent: {
      deps: { config: DEFAULT_CONFIG, session: { id: "fixture" } },
      injections: { peek: () => [] },
    } as never,
    getBgTasksOpen: () => false,
    turnGuard: guard,
    setTranscript: () => {},
    showDismissibleError: (meta) => {
      shown.push(meta);
    },
    postTurnDrain: createPostTurnDrain(readFixtureScreening),
    autoResumeDispatch: createAutoClearDispatch({
      holdMs: 0,
      scheduler: (callback) => {
        fire = callback;
        return () => {};
      },
    }),
  });

  const unhandled = await unhandledRejectionsDuring(async () => {
    wake();
    fire();
  });

  expect(unhandled).toEqual([]);
  expect(shown.map((meta) => [meta.title, meta.summary, meta.actions])).toEqual([
    [
      "Something went wrong",
      "fixture failure after acceptance",
      [{ id: "cancel", label: "Dismiss" }],
    ],
  ]);
  expect(getQueueMessages()).toEqual([]);
});

it("shows a typed prompt's escaped failure instead of leaving it unhandled", async () => {
  const shown: string[] = [];
  const submit = createSubmitPrompt({
    turnGuard: new TurnGuard(),
    promptHookGate: async (_text, run) => {
      await run([]);
      return true;
    },
    runSubmittedTurn: async () => {
      throw new Error("fixture failure after the prompt was sent");
    },
    handleSlash: () => false,
    requestBackgroundResume: () => {},
    showDismissibleError: (meta) => {
      shown.push(meta.summary);
    },
  });

  const unhandled = await unhandledRejectionsDuring(() =>
    submit({ text: "fixture prompt", enqueue: () => {} }),
  );

  expect(unhandled).toEqual([]);
  expect(shown).toEqual(["fixture failure after the prompt was sent"]);
});
