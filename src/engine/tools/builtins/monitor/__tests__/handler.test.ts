import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { get as getTask } from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  killBackground,
  listBackground,
  SHELLS,
  stopBackgroundShell,
} from "@/engine/tools/builtins/background.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { Monitor } from "../handler.ts";

const runtimeBefore = getRuntimeKind();
const WAIT_STEP_MS = 20;
const WAIT_LIMIT_MS = 8_000;
/** Long enough for a loaded machine to start the shell and read its first line before the watch ends. */
const SLOW_START_WATCH_MS = 4_000;

beforeEach(() => {
  emitQueue._resetForTests();
  setRuntimeKind("interactive");
});

afterEach(() => {
  for (const shell of listBackground()) killBackground(shell.id);
  emitQueue._resetForTests();
  setRuntimeKind(runtimeBefore);
});

function context(): RequestContext {
  return {
    provider: "anthropic",
    model: "<model>",
    effort: null,
    permissionMode: "yolo",
    sessionId: `<session>-${crypto.randomUUID()}`,
    cwd: process.cwd(),
    originalCwd: process.cwd(),
  };
}

async function runMonitor(input: Record<string, unknown>): Promise<ToolResult> {
  return Monitor.run(
    {
      id: `call-${crypto.randomUUID()}`,
      name: "Monitor",
      input: { timeout_ms: 300_000, ...input },
    },
    context(),
  );
}

function taskIdOf(result: ToolResult): string {
  const id = /task (\S+),/.exec(String(result.content))?.[1];
  if (id === undefined) throw new Error(`no task in ${String(result.content)}`);
  return id;
}

/** The notifications queued for the model about one task, in arrival order. */
function notificationsFor(taskId: string): string[] {
  return emitQueue
    .peek()
    .flatMap((item) => (item.payload.kind === "task_notification_xml" ? [item.payload.text] : []))
    .filter((text) => text.includes(`<task-id>${taskId}</task-id>`));
}

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; waited < WAIT_LIMIT_MS; waited += WAIT_STEP_MS) {
    if (condition()) return;
    await Bun.sleep(WAIT_STEP_MS);
  }
  throw new Error("condition never held");
}

/** The stop its owner's TaskStop makes: the stop itself is told by the call's result. */
function stopQuietly(taskId: string): void {
  stopBackgroundShell(taskId, { reason: "Killed by parent agent", suppressRootNotification: true });
}

function eventNotification(taskId: string, description: string, event: string): string {
  return `<task-notification>\n<task-id>${taskId}</task-id>\n<summary>Monitor event: "${description}"</summary>\n<event>${event}</event>\n</task-notification>`;
}

describe("Monitor with a command", () => {
  test("answers with the task and when the watch expires", async () => {
    const result = await runMonitor({
      description: "ticks",
      command: "sleep 5",
      timeout_ms: 60_000,
    });
    expect(result.is_error).toBeUndefined();
    expect(result.content).toBe(
      `Monitor started (task ${taskIdOf(result)}, expires in 1m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`,
    );
    expect(Monitor.render?.formatResult?.(String(result.content), {})).toBe(
      `Monitor started · task ${taskIdOf(result)} · timeout 1m`,
    );
  });

  test("caps a long watch at thirty minutes in an interactive session", async () => {
    const result = await runMonitor({
      description: "long",
      command: "sleep 5",
      timeout_ms: 3_600_000,
    });
    expect(result.content).toContain("expires in 30m unless");
  });

  test("delivers each stdout line as an event, then tells that the stream ended", async () => {
    const result = await runMonitor({
      description: "tick probe",
      command: "echo tick 1; sleep 0.5; echo tick 2; echo hidden >&2; sleep 0.5",
    });
    const taskId = taskIdOf(result);
    await until(() => getTask(taskId)?.status === "completed");
    const notifications = notificationsFor(taskId);
    expect(notifications.slice(0, 2)).toEqual([
      eventNotification(taskId, "tick probe", "tick 1"),
      eventNotification(taskId, "tick probe", "tick 2"),
    ]);
    expect(notifications.join("\n")).not.toContain("hidden");
    const ending = notifications[2] ?? "";
    expect(ending).toContain("<status>completed</status>");
    expect(ending).toContain('<summary>Monitor "tick probe" stream ended</summary>');
    expect(ending).not.toContain("<event>");
  });

  test("a failing script ends with its exit code and the lines it left", async () => {
    const result = await runMonitor({ description: "failing", command: "echo bad; exit 3" });
    const taskId = taskIdOf(result);
    await until(() => getTask(taskId)?.status === "error");
    const ending = notificationsFor(taskId).at(-1) ?? "";
    expect(ending).toContain("<status>failed</status>");
    expect(ending).toContain(
      '<summary>Monitor "failing" script failed (exit 3)</summary>\n<event>bad</event>',
    );
  });

  test("a silent script ends without output", async () => {
    const result = await runMonitor({ description: "silent", command: "true" });
    const taskId = taskIdOf(result);
    await until(() => getTask(taskId)?.status === "completed");
    expect(notificationsFor(taskId).at(-1)).toContain(
      '<summary>Monitor "silent" ended without producing output (exit 0)</summary>',
    );
  });

  test("expires with one notice that names the stderr it saw, and stops silently", async () => {
    const result = await runMonitor({
      description: "stderr probe",
      command: "echo oops >&2; sleep 30",
      timeout_ms: SLOW_START_WATCH_MS,
    });
    const taskId = taskIdOf(result);
    await until(() => getTask(taskId)?.status === "killed");
    const notifications = notificationsFor(taskId);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain(
      "<event>[Monitor expired after 4s with no events delivered. Its command wrote to stderr, which isn't delivered as events",
    );
    expect(notifications[0]).toContain(
      "Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]</event>",
    );
  });

  test("a stopped command tells nothing more, the lines in its window included", async () => {
    const result = await runMonitor({
      description: "stopped",
      // Ignoring the stop signal keeps the shell alive past the stop for a while.
      command: "trap '' TERM; echo pending; sleep 30",
      timeout_ms: SLOW_START_WATCH_MS,
    });
    const taskId = taskIdOf(result);
    await until(() => (SHELLS.get(taskId)?.stdout.buffer.length ?? 0) > 0);
    stopQuietly(taskId);
    await Bun.sleep(SLOW_START_WATCH_MS + 300);
    expect(notificationsFor(taskId)).toEqual([]);
  });

  test("counts the events it delivered when it expires", async () => {
    const result = await runMonitor({
      description: "ticker",
      command: "while true; do echo tick; sleep 0.4; done",
      timeout_ms: 1_000,
    });
    const taskId = taskIdOf(result);
    await until(() => getTask(taskId)?.status === "killed");
    expect(notificationsFor(taskId).at(-1)).toMatch(
      /<event>\[Monitor expired after 1s with \d events? delivered\. Re-arm it if you still need the watch\.\]<\/event>/,
    );
  });

  test("refuses a call with no source or two", async () => {
    const result = await runMonitor({ description: "none" });
    expect(result.is_error).toBe(true);
    expect(result.content).toBe(
      '<tool_use_error>InputValidationError: [\n  {\n    "code": "custom",\n    "path": [],\n    "message": "exactly one of command or ws"\n  }\n]</tool_use_error>',
    );
  });
});

describe("Monitor with a WebSocket", () => {
  test("delivers text frames, sizes binary ones and ends at the close", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, current) =>
        current.upgrade(request) ? undefined : new Response("no", { status: 400 }),
      websocket: {
        open(socket) {
          socket.send("frame one");
          setTimeout(() => socket.send(new Uint8Array([1, 2, 3])), 300);
          setTimeout(() => socket.close(4001, "bye"), 600);
        },
        message() {},
      },
    });
    try {
      const result = await runMonitor({
        description: "socket probe",
        ws: { url: `ws://127.0.0.1:${server.port}` },
      });
      const taskId = taskIdOf(result);
      expect(taskId.startsWith("s")).toBe(true);
      await until(() => getTask(taskId)?.status === "killed");
      expect(notificationsFor(taskId)).toEqual([
        eventNotification(taskId, "socket probe", "frame one"),
        eventNotification(taskId, "socket probe", "[binary frame, 3 bytes]"),
        eventNotification(taskId, "socket probe", "[WebSocket closed: 4001 bye]"),
      ]);
    } finally {
      server.stop(true);
    }
  });

  test("refuses a URL the socket cannot open, leaving no task behind", async () => {
    const before = listBackground().length;
    const result = await runMonitor({
      description: "fragment",
      ws: { url: "ws://127.0.0.1:9/#x" },
    });
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toStartWith("Monitor cannot open a WebSocket to 127.0.0.1: ");
    expect(listBackground()).toHaveLength(before);
  });

  test("a stopped socket tells nothing more", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, current) =>
        current.upgrade(request) ? undefined : new Response("no", { status: 400 }),
      websocket: {
        open(socket) {
          setTimeout(() => socket.send("late frame"), 300);
        },
        message() {},
      },
    });
    try {
      const result = await runMonitor({
        description: "stopped socket",
        ws: { url: `ws://localhost:${server.port}` },
      });
      const taskId = taskIdOf(result);
      await Bun.sleep(100);
      stopQuietly(taskId);
      await Bun.sleep(500);
      expect(notificationsFor(taskId)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("refuses a host in a private range before dialing", async () => {
    const result = await runMonitor({
      description: "metadata",
      ws: { url: "ws://169.254.169.254/" },
    });
    expect(result).toMatchObject({
      is_error: true,
      content:
        "Monitor cannot open a WebSocket to 169.254.169.254: the address is in a private, link-local, or cloud-metadata range.",
    });
  });
});
