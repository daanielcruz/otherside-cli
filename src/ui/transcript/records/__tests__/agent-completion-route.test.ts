import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { clear, reopenTask, startTask, taskRunRef } from "@/engine/background/tasks/background.ts";
import {
  buildAgentLaunchReceipt,
  wrapNotificationForModel,
} from "@/engine/background/tasks/notification.ts";
import { routeForkEventToTask } from "@/engine/background/tasks/progress.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import {
  commitDispatchToolResult,
  type DispatchEntry,
  settleDispatch,
} from "@/engine/queue/runtime/turn/dispatch-settle.ts";
import { deliverNotificationRecords } from "@/engine/queue/runtime/turn/tool-dispatch.ts";
import { appendRecord, loadSessionForResume, Session } from "@/engine/session/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { AsyncStream } from "@/kernel/std/stream/async.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import { sessionRecordsToTranscript } from "../from-records.ts";

function resetTasks(): void {
  clear();
  emitQueue._resetForTests();
}

beforeEach(resetTasks);
afterEach(resetTasks);

for (const boundary of ["turn_start", "mid_turn", "tool_loop_end"] as const) {
  test(`the ${boundary} drain replays the answering route instead of the detached launch route`, async () => {
    const session = new Session(crypto.randomUUID(), tmpdir());
    const host = turnHost(session.id, { cwd: session.cwd });
    host.deps.session = session;
    const call = { name: "Agent", id: "call-agent", input: { description: "Check" } };
    await appendRecord(session, {
      type: "tool_call",
      ts: new Date().toISOString(),
      call_id: call.id,
      tool_name: call.name,
      args: call.input,
    });
    const initial = { provider: "deepseek", model: "first", signInId: "x231" } as const;
    const task = startTask({
      parentToolCallId: call.id,
      agentName: "worker",
      sessionId: session.id,
      ...initial,
    });
    const reply = Promise.withResolvers<ToolResult>();
    const finished = Promise.withResolvers<void>();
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
      releaseController: finished.resolve,
      outcome: Promise.resolve({ kind: "failed", error: null }),
    };
    const outcome = await settleDispatch(host, entry, () => false);
    expect(outcome).toEqual({
      kind: "backgrounded",
      placeholder: buildAgentLaunchReceipt(task.id),
    });
    commitDispatchToolResult(entry);
    const finalRoute = { provider: "anthropic", model: "second" } as const;
    const finalSignInId = "x327";
    const expectNoSignIns = (text: string): void => {
      // The random task id is public and can itself contain either fixture id.
      const withoutTaskId = text.replaceAll(task.id, "<task>");
      expect(withoutTaskId).not.toContain(initial.signInId);
      expect(withoutTaskId).not.toContain(finalSignInId);
    };
    routeForkEventToTask(task.id, {
      kind: "fork_start",
      forkId: task.id,
      name: task.agentName,
      ...finalRoute,
      signInId: finalSignInId,
    });
    reply.resolve({ tool_use_id: call.id, content: "Answer" });
    await finished.promise;
    // Another generation can start before main reads the completed generation's answer.
    expect(reopenTask(task.id, initial)).toBeDefined();
    const drain = emitQueue.drainForBoundary(boundary);
    const [notice] = drain.notifications;
    if (!notice) throw new Error("expected a completion notification");
    expect(notice.text).toContain("<result>Answer</result>");
    expectNoSignIns(notice.text);
    expect(drain.llmBlocks).toEqual([
      { type: "text", text: wrapNotificationForModel(notice.text) },
    ]);
    expect(await Array.fromAsync(deliverNotificationRecords(host, drain.notifications))).toEqual(
      [],
    );
    const { tailRecords } = await loadSessionForResume(session.id, session.cwd);
    const receipt = tailRecords.find((record) => record.type === "tool_result");
    expect(receipt).toMatchObject({
      agentSignInId: initial.signInId,
      result: buildAgentLaunchReceipt(task.id),
    });
    const attachment = tailRecords.find((record) => record.type === "attachment");
    expect(attachment?.attachment).toStrictEqual({
      type: "queued_command",
      commandMode: "task-notification",
      isMeta: true,
      prompt: notice.text,
      ...(notice.notificationId !== undefined ? { notificationId: notice.notificationId } : {}),
    });
    const row = sessionRecordsToTranscript(tailRecords).find(
      (entry) => entry.id === `r_${call.id}`,
    );
    expect(row).toMatchObject({
      agentRoute: finalRoute,
      agentProvider: finalRoute.provider,
      agentModel: finalRoute.model,
      agentSignInId: finalSignInId,
    });
    const messages = JSON.stringify(sessionRecordsToMessages(tailRecords));
    expect(messages).toContain("<result>Answer</result>");
    expectNoSignIns(messages);
    const legacy = tailRecords.map((record) => {
      if (record.type !== "attachment") return record;
      const { agentRoute: _route, agentSignInId: _signInId, ...rest } = record;
      return rest;
    });
    expect(
      sessionRecordsToTranscript(legacy).find((entry) => entry.id === `r_${call.id}`),
    ).toMatchObject({ agentProvider: initial.provider, agentSignInId: initial.signInId });
  });
}
