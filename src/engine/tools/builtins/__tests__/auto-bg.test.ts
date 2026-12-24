import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  get as getBackgroundTask,
  subscribeCompletion,
} from "@/engine/background/tasks/background.ts";
import { defaultBackgroundTimeoutMs } from "@/engine/tools/_infra/command-analysis/timeouts.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { runForegroundWithAutoBg } from "../auto-bg.ts";
import { killBackground, listBackground, SHELLS } from "../background.ts";
import * as shellExec from "../exec.ts";

const runtimeBefore = getRuntimeKind();

afterEach(() => {
  for (const shell of listBackground()) {
    killBackground(shell.id);
  }
  setRuntimeKind(runtimeBefore);
});

describe("runForegroundWithAutoBg", () => {
  it("moves a command still running at its timeout to the background", async () => {
    const outcome = await runForegroundWithAutoBg({
      command: "cd . && sleep 30",
      displayCommand: "<description>",
      parentToolCallId: "call-timeout-handoff",
      timeoutMs: 50,
      movesOnTimeout: true,
      cwd: process.cwd(),
    });

    expect(outcome.promoted).toBe(true);
    if (!outcome.promoted) return;
    expect(outcome.cause).toBe("timeout");
    expect(SHELLS.get(outcome.shellId)?.status).toBe("running");
  });

  it("stops a command at its timeout when it does not move", async () => {
    const outcome = await runForegroundWithAutoBg({
      command: "sleep 30",
      displayCommand: "<description>",
      parentToolCallId: "call-timeout-stop",
      timeoutMs: 50,
      movesOnTimeout: false,
      cwd: process.cwd(),
    });

    expect(outcome.promoted).toBe(false);
    if (outcome.promoted) return;
    expect(outcome.result.timedOut).toBe(true);
  });

  it("captures post-exit output in a promoted task result", async () => {
    let resolveExit: (code: number | null) => void = () => {};
    const exited = new Promise<number | null>((resolve) => {
      resolveExit = resolve;
    });
    let stdoutController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const actual = shellExec.spawnShell("sleep 300", { cwd: process.cwd() });
    const spawnSpy = spyOn(shellExec, "spawnShell").mockReturnValue({
      stdout,
      stderr,
      exited,
      pid: actual.pid,
      kill: () => {},
    } as never);
    let taskId = "";
    let unsubscribe = () => {};
    const completed = new Promise<string>((resolve) => {
      unsubscribe = subscribeCompletion((task) => {
        if (task.id !== taskId) return;
        unsubscribe();
        resolve(task.result?.content ?? "");
      });
    });

    try {
      const outcome = await runForegroundWithAutoBg({
        command: "ignored",
        displayCommand: "promoted post-exit drain test",
        parentToolCallId: "call-promoted-post-exit-drain",
        timeoutMs: 10_000,
        movesOnTimeout: false,
        cwd: process.cwd(),
        userBgSignaled: Promise.resolve(),
      });
      expect(outcome.promoted).toBe(true);
      if (!outcome.promoted) return;
      taskId = outcome.shellId;
      expect(SHELLS.get(taskId)?.stopWatchdog).toBeFunction();

      resolveExit(0);
      await Promise.resolve();
      stdoutController?.enqueue(new TextEncoder().encode("promoted late tail\n"));
      stdoutController?.close();

      expect(await completed).toContain("promoted late tail");
      expect(SHELLS.get(taskId)?.stopWatchdog).toBeUndefined();
    } finally {
      unsubscribe();
      spawnSpy.mockRestore();
      await shellExec.terminateShell(actual);
    }
  });

  it("detaches the foreground abort listener after promotion", async () => {
    const controller = new AbortController();
    const originalRemoveEventListener = controller.signal.removeEventListener.bind(
      controller.signal,
    );
    let removedAbortListener = false;
    controller.signal.removeEventListener = ((type, listener, options) => {
      if (type === "abort") removedAbortListener = true;
      return originalRemoveEventListener(type, listener, options);
    }) as AbortSignal["removeEventListener"];

    const outcome = await runForegroundWithAutoBg({
      command: 'bun -e "setTimeout(() => {}, 5000)"',
      displayCommand: "long-running test command",
      parentToolCallId: "call_test",
      timeoutMs: 10_000,
      movesOnTimeout: false,
      cwd: process.cwd(),
      signal: controller.signal,
      userBgSignaled: Promise.resolve(),
    });

    expect(outcome.promoted).toBe(true);
    expect(removedAbortListener).toBe(true);
  });

  it("stamps sessionId on the promoted background shell task", async () => {
    const sessionId = "session-promoted-shell";
    const outcome = await runForegroundWithAutoBg({
      command: 'bun -e "setTimeout(() => {}, 5000)"',
      displayCommand: "promoted session stamp test",
      parentToolCallId: "call-promoted-session-stamp",
      timeoutMs: 10_000,
      movesOnTimeout: false,
      cwd: process.cwd(),
      sessionId,
      userBgSignaled: Promise.resolve(),
    });

    expect(outcome.promoted).toBe(true);
    if (!outcome.promoted) return;
    expect(getBackgroundTask(outcome.shellId)?.sessionId).toBe(sessionId);
  });

  it("gives a moved command the default background time limit outside an interactive session", async () => {
    setRuntimeKind("print");
    const outcome = await runForegroundWithAutoBg({
      command: "sleep 30",
      displayCommand: "<description>",
      parentToolCallId: "call-promoted-deadline",
      timeoutMs: 10_000,
      movesOnTimeout: false,
      cwd: process.cwd(),
      userBgSignaled: Promise.resolve(),
    });

    expect(outcome.promoted).toBe(true);
    if (!outcome.promoted) return;
    expect(outcome.deadlineMs).toBe(defaultBackgroundTimeoutMs());
    expect(SHELLS.get(outcome.shellId)?.stopDeadline).toBeFunction();
  });

  it("moves a command without a time limit in an interactive session", async () => {
    setRuntimeKind("interactive");
    const outcome = await runForegroundWithAutoBg({
      command: "sleep 30",
      displayCommand: "<description>",
      parentToolCallId: "call-promoted-unlimited",
      timeoutMs: 10_000,
      movesOnTimeout: false,
      cwd: process.cwd(),
      userBgSignaled: Promise.resolve(),
    });

    expect(outcome.promoted).toBe(true);
    if (!outcome.promoted) return;
    expect(outcome.deadlineMs).toBeUndefined();
    expect(SHELLS.get(outcome.shellId)?.stopDeadline).toBeUndefined();
  });
});
