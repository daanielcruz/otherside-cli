import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clear,
  get,
  list,
  resetEmitThrottleForTests,
} from "@/engine/background/tasks/background.ts";
import * as controllers from "@/engine/background/tasks/background-controllers.ts";
import {
  createMcpAutoBackgroundRunner,
  mcpAutoBackgroundMs,
  moveForegroundMcpCallsToBackground,
  stopBackgroundMcpCalls,
} from "@/engine/mcp/auto-background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { TaskStop } from "@/engine/tools/builtins/task/task-control.ts";
import type { McpCallOutcome, McpCallStart, McpToolCall } from "@/kernel/mcp/client/call-runner.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";

const ENV_KEYS = [
  "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS",
  "CLAUDE_AUTO_BACKGROUND_TASKS",
  "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
  "OTHERSIDE_DISABLE_BACKGROUND_TASKS",
] as const;

interface PendingCall {
  call: McpToolCall;
  started: McpCallStart[];
  settle: (outcome: McpCallOutcome) => void;
}

function pendingCall(overrides: Partial<McpToolCall> = {}): PendingCall {
  const started: McpCallStart[] = [];
  let settle: (outcome: McpCallOutcome) => void = () => {};
  const call: McpToolCall = {
    serverName: "slow",
    toolName: "wait",
    toolUseId: "toolu_1",
    transportType: "stdio",
    ownerId: undefined,
    sessionId: "session-1",
    cwd: "/work",
    signal: undefined,
    progressSink: undefined,
    start: (options) => {
      started.push(options);
      return new Promise<McpCallOutcome>((resolve) => {
        settle = resolve;
        options.signal?.addEventListener("abort", () =>
          resolve({ kind: "failed", message: "aborted", aborted: true }),
        );
      });
    },
    ...overrides,
  };
  return { call, started, settle: (outcome) => settle(outcome) };
}

function returned(content: string, isError = false): McpCallOutcome {
  return {
    kind: "returned",
    result: { tool_use_id: "toolu_1", content, ...(isError ? { is_error: true } : {}) },
  };
}

function textOf(result: ToolResult): string {
  return typeof result.content === "string" ? result.content : "";
}

function notificationTexts(): string[] {
  return emitQueue
    .peek()
    .map((item) => (item.payload.kind === "task_notification_xml" ? item.payload.text : ""))
    .filter((text) => text.length > 0);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

const savedEnv: Record<string, string | undefined> = {};
const savedKind = getRuntimeKind();
const noElicitation = () => false;

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  setRuntimeKind("interactive");
  clear();
  resetEmitThrottleForTests();
  controllers._resetForTests();
  emitQueue._resetForTests();
});

afterEach(() => {
  jest.useRealTimers();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  setRuntimeKind(savedKind);
  clear();
  controllers._resetForTests();
  emitQueue._resetForTests();
});

describe("mcpAutoBackgroundMs", () => {
  test("defaults to two minutes", () => {
    expect(mcpAutoBackgroundMs("stdio")).toBe(120_000);
  });

  test("reads the override and clamps it", () => {
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "5000";
    expect(mcpAutoBackgroundMs("http")).toBe(5000);
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "-7";
    expect(mcpAutoBackgroundMs("http")).toBe(0);
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "99999999999";
    expect(mcpAutoBackgroundMs("http")).toBe(2_147_483_647);
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "0";
    expect(mcpAutoBackgroundMs("http")).toBe(0);
  });

  test("never moves calls to an editor's own server", () => {
    expect(mcpAutoBackgroundMs("sse-ide")).toBe(0);
    expect(mcpAutoBackgroundMs("ws-ide")).toBe(0);
  });

  test("is off when background tasks are disabled", () => {
    process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
    expect(mcpAutoBackgroundMs("stdio")).toBe(0);
  });

  test("is off in print mode unless background tasks are asked for", () => {
    setRuntimeKind("print");
    expect(mcpAutoBackgroundMs("stdio")).toBe(0);
    process.env.CLAUDE_AUTO_BACKGROUND_TASKS = "1";
    expect(mcpAutoBackgroundMs("stdio")).toBe(120_000);
  });
});

describe("auto-background runner", () => {
  test("a call that settles in time returns its own result", async () => {
    jest.useFakeTimers();
    const run = createMcpAutoBackgroundRunner(noElicitation);
    const pending = pendingCall();
    const result = run(pending.call);
    pending.settle(returned("done"));
    expect(textOf(await result)).toBe("done");
    expect(list()).toHaveLength(0);
  });

  test("a call that outlasts its timer moves to the background and notifies once", async () => {
    jest.useFakeTimers();
    const run = createMcpAutoBackgroundRunner(noElicitation);
    const pending = pendingCall();
    const result = run(pending.call);
    jest.advanceTimersByTime(120_000);
    const handoff = await result;
    const text = textOf(handoff);
    const [task] = list();
    expect(task?.kind).toBe("mcp");
    expect(handoff.meta).toEqual({ kind: "mcp_background", task_id: task?.id ?? "" });
    expect(text).toBe(
      `MCP tool "slow - wait" is still running after 120s. It was moved to the background as task ${task?.id} and keeps running; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "${task?.id}". Note: it does not survive exiting this session.`,
    );

    pending.settle(returned("the answer"));
    await flush();
    const notes = notificationTexts();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("<status>completed</status>");
    expect(notes[0]).toContain('<summary>MCP tool "slow - wait" completed</summary>');
    expect(notes[0]).toContain("<result>the answer</result>");
    pending.settle(returned("again"));
    await flush();
    expect(notificationTexts()).toHaveLength(1);
  });

  test("the turn's abort no longer reaches a call once it is in the background", async () => {
    jest.useFakeTimers();
    const turn = new AbortController();
    const pending = pendingCall({ signal: turn.signal });
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    jest.advanceTimersByTime(120_000);
    await result;
    turn.abort();
    expect(pending.started[0]?.signal?.aborted).toBe(false);
  });

  test("sending queued messages now moves the call at once", async () => {
    jest.useFakeTimers();
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    expect(moveForegroundMcpCallsToBackground()).toBe(true);
    const text = textOf(await result);
    const id = list()[0]?.id;
    expect(text).toStartWith(
      `MCP tool "slow - wait" was moved to the background as task ${id} so that a message that arrived while it was running can reach you; it was not interrupted and keeps running; you'll receive`,
    );
    expect(moveForegroundMcpCallsToBackground()).toBe(false);
  });

  test("a pending question keeps the call in the foreground", async () => {
    jest.useFakeTimers();
    let asking = true;
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(() => asking)(pending.call);
    jest.advanceTimersByTime(120_000);
    expect(moveForegroundMcpCallsToBackground()).toBe(false);
    asking = false;
    pending.settle(returned("answered"));
    expect(textOf(await result)).toBe("answered");
    expect(list()).toHaveLength(0);
  });

  test("a tool error and a failed call report differently", async () => {
    jest.useFakeTimers();
    const run = createMcpAutoBackgroundRunner(noElicitation);
    const toolError = pendingCall({ toolUseId: "toolu_a" });
    const failed = pendingCall({ toolUseId: "toolu_b" });
    const first = run(toolError.call);
    const second = run(failed.call);
    jest.advanceTimersByTime(120_000);
    await Promise.all([first, second]);
    toolError.settle(returned("bad input", true));
    failed.settle({ kind: "failed", message: "connection closed", aborted: false });
    await flush();
    const notes = notificationTexts().join("\n");
    expect(notes).toContain('<summary>MCP tool "slow - wait" returned an error</summary>');
    expect(notes).toContain("<error>bad input</error>");
    expect(notes).toContain('<summary>MCP tool "slow - wait" failed</summary>');
    expect(notes).toContain("<error>connection closed</error>");
    expect(notes.match(/<status>failed<\/status>/g)).toHaveLength(2);
  });

  test("an abort from elsewhere settles the task as stopped", async () => {
    jest.useFakeTimers();
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    jest.advanceTimersByTime(120_000);
    await result;
    pending.settle({ kind: "failed", message: "aborted", aborted: true });
    await flush();
    expect(list()[0]?.status).toBe("killed");
    expect(notificationTexts()[0]).toContain("<status>killed</status>");
  });

  test("TaskStop aborts the call and its result is the only report", async () => {
    jest.useFakeTimers();
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    jest.advanceTimersByTime(120_000);
    await result;
    const id = list()[0]?.id ?? "";
    const stopped = await TaskStop.run(
      { id: "toolu_stop", name: "TaskStop", input: { task_id: id } },
      { cwd: "/tmp", sessionId: "s" } as never,
    );
    expect(stopped.is_error).toBeUndefined();
    expect(pending.started[0]?.signal?.aborted).toBe(true);
    await flush();
    expect(get(id)?.status).toBe("killed");
    expect(notificationTexts()).toHaveLength(0);
  });

  test("the session ending stops background calls without a notification", async () => {
    jest.useFakeTimers();
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    jest.advanceTimersByTime(120_000);
    await result;
    stopBackgroundMcpCalls();
    expect(pending.started[0]?.signal?.aborted).toBe(true);
    await flush();
    expect(notificationTexts()).toHaveLength(0);
  });

  test("a disabled timer runs the call in the foreground on the turn's signal", async () => {
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "0";
    const turn = new AbortController();
    const pending = pendingCall({ signal: turn.signal });
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    expect(moveForegroundMcpCallsToBackground()).toBe(false);
    expect(pending.started[0]?.signal).toBe(turn.signal);
    pending.settle(returned("ok"));
    expect(textOf(await result)).toBe("ok");
  });

  test("a subagent's call becomes its task: it stops it and the result goes to it", async () => {
    jest.useFakeTimers();
    const releaseOwner = emitQueue.registerOwner("fork-1");
    try {
      const pending = pendingCall({ ownerId: "fork-1" });
      const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
      jest.advanceTimersByTime(120_000);
      await result;
      const task = list()[0];
      expect(task?.ownerId).toBe("fork-1");
      expect(task?.sessionId).toBe("session-1");
      pending.settle(returned("for the fork"));
      await flush();
      const [item] = emitQueue.peek();
      expect(item?.target).toBe("inventory");
      expect(item?.ownerId).toBe("fork-1");
    } finally {
      releaseOwner();
    }
  });

  test("the agent that made the call can stop it with TaskStop", async () => {
    jest.useFakeTimers();
    const pending = pendingCall({ ownerId: "fork-1" });
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    jest.advanceTimersByTime(120_000);
    await result;
    const id = list()[0]?.id ?? "";
    const stopped = await TaskStop.run(
      { id: "toolu_stop", name: "TaskStop", input: { task_id: id } },
      { cwd: "/tmp", sessionId: "s", agentOwnerId: "fork-1" } as never,
    );
    expect(stopped.is_error).toBeUndefined();
    expect(pending.started[0]?.signal?.aborted).toBe(true);
  });

  test("a message for the main conversation leaves a subagent's calls in the foreground", async () => {
    jest.useFakeTimers();
    const pending = pendingCall({ ownerId: "fork-1" });
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    expect(moveForegroundMcpCallsToBackground()).toBe(false);
    expect(moveForegroundMcpCallsToBackground("fork-1")).toBe(true);
    await result;
    expect(list()[0]?.ownerId).toBe("fork-1");
  });

  test("an image in a background result is saved and referenced by its file", async () => {
    jest.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "mcp-bg-images-"));
    process.env.OTHERSIDE_TOOL_RESULTS_DIR = dir;
    try {
      const pending = pendingCall();
      const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
      jest.advanceTimersByTime(120_000);
      await result;
      pending.settle({
        kind: "returned",
        result: {
          tool_use_id: "toolu_1",
          content: [
            { type: "text", text: "a chart" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
            },
          ],
        },
      });
      await flush();
      const note = notificationTexts()[0] ?? "";
      expect(note).not.toContain("[image:");
      const saved = readdirSync(dir);
      expect(saved).toHaveLength(1);
      expect(note).toContain(join(dir, saved[0] ?? ""));
    } finally {
      delete process.env.OTHERSIDE_TOOL_RESULTS_DIR;
      removeScratch(dir);
    }
  });

  test("the user's background key moves the call at once and the model reads who moved it", async () => {
    jest.useFakeTimers();
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    expect(controllers.userCanBackground("toolu_1")).toBe(true);
    controllers.get("toolu_1")?.signal();
    const handoff = await result;
    const [task] = list();
    expect(handoff.meta).toEqual({ kind: "mcp_background", task_id: task?.id ?? "" });
    expect(textOf(handoff)).toBe(
      `MCP tool "slow - wait" was manually backgrounded by user as task ${task?.id}; it was not interrupted and keeps running; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "${task?.id}". Note: it does not survive exiting this session.`,
    );
    expect(controllers.userCanBackground("toolu_1")).toBe(false);
    expect(moveForegroundMcpCallsToBackground()).toBe(false);
  });

  test("a pending question keeps the call from the user's background key", async () => {
    jest.useFakeTimers();
    let asking = true;
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(() => asking)(pending.call);
    expect(controllers.userCanBackground("toolu_1")).toBe(false);
    asking = false;
    expect(controllers.userCanBackground("toolu_1")).toBe(true);
    pending.settle(returned("answered"));
    expect(textOf(await result)).toBe("answered");
    expect(controllers.callIds()).toEqual([]);
  });

  test("a call to an editor's own server is never the background key's to move", async () => {
    const pending = pendingCall({ transportType: "sse-ide" });
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    expect(controllers.userCanBackground("toolu_1")).toBe(false);
    pending.settle(returned("for the editor"));
    expect(textOf(await result)).toBe("for the editor");
  });

  test("a subagent's call is not the main conversation's background key to move", async () => {
    jest.useFakeTimers();
    const pending = pendingCall({ ownerId: "fork-1" });
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    expect(controllers.userCanBackground("toolu_1")).toBe(false);
    pending.settle(returned("for the fork"));
    expect(textOf(await result)).toBe("for the fork");
  });

  test("a call moved within its first second reads as running for 1s", async () => {
    jest.useFakeTimers();
    process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "100";
    const pending = pendingCall();
    const result = createMcpAutoBackgroundRunner(noElicitation)(pending.call);
    jest.advanceTimersByTime(100);
    expect(textOf(await result)).toContain("is still running after 1s.");
  });
});
