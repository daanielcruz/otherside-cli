import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { clear, startTask, taskRunRef } from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { type DispatchEntry, settleDispatch } from "@/engine/queue/runtime/turn/dispatch-settle.ts";
import { Session } from "@/engine/session/index.ts";
import { AsyncStream } from "@/kernel/std/stream/async.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";

function resetTasks(): void {
  clear();
  emitQueue._resetForTests();
}

beforeEach(resetTasks);
afterEach(resetTasks);

test("an agent moved to the background completes while other calls of the response still run", async () => {
  const session = new Session(crypto.randomUUID(), tmpdir());
  const host = turnHost(session.id, { cwd: session.cwd });
  host.deps.session = session;
  const call = { name: "Agent", id: "call-agent", input: { description: "Check" } };
  const task = startTask({
    parentToolCallId: call.id,
    agentName: "worker",
    sessionId: session.id,
  });
  const reply = Promise.withResolvers<ToolResult>();
  const released = Promise.withResolvers<void>();
  const entry: DispatchEntry = {
    call,
    queue: new AsyncStream(),
    abortController: new AbortController(),
    isAgentTool: true,
    isBackgroundable: true,
    bgTaskId: task.id,
    bgRun: taskRunRef(task),
    flags: { backgrounded: true, dispatchDone: false, settled: false },
    backgroundPromise: Promise.resolve(),
    dispatchPromise: reply.promise,
    releaseController: released.resolve,
    outcome: Promise.resolve({ kind: "failed", error: null }),
  };
  await settleDispatch(host, entry, () => false);

  reply.resolve({ tool_use_id: call.id, content: "Answer" });
  await released.promise;

  const [notice] = emitQueue.drainForBoundary("tool_loop_end").notifications;
  expect(notice?.text).toContain("<result>Answer</result>");
});
