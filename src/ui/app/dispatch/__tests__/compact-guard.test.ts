import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as dispatchModule from "@/commands/dispatch.ts";
import type { SlashResult } from "@/commands/types.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";

let restoreDispatch = () => {};
afterEach(() => restoreDispatch());

function makeDeps(turnGuard: TurnGuard, pushQueued: (text: string) => void) {
  return {
    session: { id: "s1", cwd: "/tmp", eventSeq: 0, messages: [] },
    broker: {
      read: () => ({ provider: "anthropic", model: "claude-sonnet-5" }),
    },
    agent: { deps: { config: {} } },
    version: "test",
    exit: () => {},
    mainLastContext: {},
    turnGuard,
    turnLifecycle: { beginTurn: () => {}, endTurn: () => {} },
    clearTranscript: () => {},
    applySlashResult: async () => {},
    enterBtwMode: () => {},
    slashLifecycle: { onSessionFinalize: () => {} },
    setTranscript: () => {},
    setMainTokenTotals: () => {},
    setMainLastContext: () => {},
    setProgressInputTokens: () => {},
    setProgressStartedAt: () => {},
    setConfigInitialTab: () => {},
    setLoginInitialProvider: () => {},
    pushQueued,
  } as unknown as DispatchLoopDeps;
}

describe("handleSlash(/compact) holds the TurnGuard for its whole run", () => {
  it("begins the guard synchronously, rejects a concurrent claim, and settles on completion", async () => {
    let resolveDispatch: (result: SlashResult) => void = () => {};
    const dispatch = spyOn(dispatchModule, "dispatch").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDispatch = resolve;
        }),
    );
    restoreDispatch = () => {
      dispatch.mockRestore();
    };

    const turnGuard = new TurnGuard();
    const pushed: string[] = [];
    const deps = makeDeps(turnGuard, (text) => pushed.push(text));
    const handleSlash = createHandleSlash(deps, () => {});

    const handled = handleSlash("/compact");

    expect(handled).toBe(true);
    // begin() runs synchronously before the async dispatch IIFE starts, so the
    // guard is already "running" the instant handleSlash returns.
    expect(turnGuard.active).toBe(true);
    expect(turnGuard.claim()).toBeNull(); // a concurrent dispatch loses the race
    expect(pushed).toEqual([]);

    resolveDispatch({ kind: "instant", feedback: "compacted" });
    // Let the pending microtasks (the finally + applySlashResult await) drain.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(turnGuard.active).toBe(false); // settle() ran and returned the guard to idle
  });

  it("queues the compact instead of racing a live turn when begin() returns null", () => {
    const turnGuard = new TurnGuard();
    turnGuard.begin(); // a real turn is already running
    let dispatchCalls = 0;
    const dispatch = spyOn(dispatchModule, "dispatch").mockImplementation(async () => {
      dispatchCalls += 1;
      return { kind: "instant" };
    });
    restoreDispatch = () => {
      dispatch.mockRestore();
    };

    const pushed: string[] = [];
    const deps = makeDeps(turnGuard, (text) => pushed.push(text));
    const handleSlash = createHandleSlash(deps, () => {});

    const handled = handleSlash("/compact");

    expect(handled).toBe(true);
    expect(pushed).toEqual(["/compact"]);
    expect(dispatchCalls).toBe(0); // never entered the async dispatch path
  });
});
