import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { clear, list } from "@/engine/background/tasks/background.ts";
import { buildUserBackgroundedShellReceipt } from "@/engine/background/tasks/notification.ts";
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

function movedCommand(dispatchPromise: Promise<ToolResult>): DispatchEntry {
  return {
    call: { name: "Bash", id: "call-bash", input: { command: "make" } },
    queue: new AsyncStream(),
    abortController: new AbortController(),
    isAgentTool: false,
    isBackgroundable: true,
    bgTaskId: undefined,
    flags: { backgrounded: true, dispatchDone: false, settled: false },
    backgroundPromise: Promise.resolve(),
    dispatchPromise,
    outcome: Promise.resolve({ kind: "failed", error: null }),
  };
}

function settle(entry: DispatchEntry): ReturnType<typeof settleDispatch> {
  const session = new Session(crypto.randomUUID(), tmpdir());
  const host = turnHost(session.id, { cwd: session.cwd });
  host.deps.session = session;
  return settleDispatch(host, entry, () => false);
}

test("a command moved to the background answers with its own account of the move", async () => {
  const account = "Command was manually backgrounded by user with ID: shell-1.";
  const reply = Promise.withResolvers<ToolResult>();
  const settling = settle(movedCommand(reply.promise));

  setTimeout(() =>
    reply.resolve({
      tool_use_id: "call-bash",
      content: account,
      meta: { kind: "bash", status: "background", shell_id: "shell-1" },
    }),
  );

  expect(await settling).toEqual({ kind: "backgrounded", placeholder: account });
});

test("a moved command that has not answered in time is named by the task opened for it", async () => {
  const entry = movedCommand(new Promise<ToolResult>(() => {}));

  const outcome = await settle(entry);

  const [task] = list();
  expect(outcome).toEqual({
    kind: "backgrounded",
    placeholder: buildUserBackgroundedShellReceipt(task?.id ?? ""),
  });
});
