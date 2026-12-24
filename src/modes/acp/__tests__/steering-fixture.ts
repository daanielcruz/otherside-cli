import { spyOn } from "bun:test";
import * as files from "node:fs/promises";
import { join } from "node:path";
import { completeTask, startTask } from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { ProtocolConnection } from "@/modes/acp/protocol/connection.ts";

const gates = new Map<string, () => void>();
const lifecycleTasks = new Map<string, string>();
process.on("message", (message: unknown) => {
  if (isRecord(message) && typeof message.release === "string") gates.get(message.release)?.();
});

function report(operation: string): void {
  process.send?.({ kind: "provider-request", operation });
}

async function hold(name: string, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      gates.delete(name);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    gates.set(name, finish);
    signal?.addEventListener("abort", finish, { once: true });
    report(name);
    if (signal?.aborted) finish();
  });
}

const notify = ProtocolConnection.prototype.notify;
spyOn(ProtocolConnection.prototype, "notify").mockImplementation(async function (
  this: ProtocolConnection,
  method,
  params,
) {
  await notify.call(this, method, params);
  if (
    method === "session/update" &&
    isRecord(params.update) &&
    params.update.sessionUpdate === "user_message_chunk" &&
    isRecord(params.update.content) &&
    params.update.content.text === "steer payload held publication"
  )
    await hold("delivery-publication");
});

const appendFile = files.appendFile;
spyOn(files, "appendFile").mockImplementation(async (path, data, options) => {
  if (typeof data === "string" && data.includes("steer write failure beta")) {
    const prefix = data.slice(0, data.indexOf("steer write failure beta"));
    await appendFile(path, prefix, options);
    throw Object.assign(new Error("Fixture batch persistence failure"), { code: "EIO" });
  }
  if (typeof data === "string" && data.includes("hello held prompt approval")) {
    await appendFile(path, data, options);
    await hold("prompt-write");
    return;
  }
  if (typeof data === "string" && data.includes("steer held delivery alpha")) {
    await appendFile(path, data, options);
    await hold("delivery-write");
    return;
  }
  return appendFile(path, data, options);
});

export async function* steeringStream(
  ctx: RequestContext,
  prompt: string,
  blocks: ContentBlock[],
): AsyncGenerator<ProviderEvent> {
  const hasResult = blocks.some(
    (block) => block.type === "tool_result" && block.tool_use_id === "steer-tool",
  );
  const hasSteer = blocks.some(
    (block) => block.type === "text" && block.text.includes("steer payload"),
  );
  if (hasResult || hasSteer) {
    const task = lifecycleTasks.get(ctx.sessionId);
    if (task) {
      completeTask(task, { content: "complete", isError: false });
      lifecycleTasks.delete(ctx.sessionId);
    }
    yield { kind: "text_delta", text: "Steering complete" };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  if (prompt === "steer-send-now-stream") {
    yield { kind: "text_delta", text: "Partial reply kept" };
    await hold("round", ctx.abortSignal);
    if (ctx.abortSignal?.aborted) return;
    yield { kind: "text_delta", text: " and the end it never streamed" };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  await hold("round", ctx.abortSignal);
  if (ctx.abortSignal?.aborted) return;
  if (prompt === "steer-auto")
    emitQueue.emit({
      class: "idle_prompt",
      target: "both",
      payload: {
        kind: "user_interrupt_message",
        text: "automatic fixture input",
        scheduledFire: "task",
      },
    });
  if (prompt === "steer-lifecycle") {
    const task = startTask({
      parentToolCallId: "lifecycle-task",
      agentName: "fixture",
      sessionId: ctx.sessionId,
      isBackgrounded: true,
    });
    lifecycleTasks.set(ctx.sessionId, task.id);
  }
  if (prompt === "steer-no-tool" || prompt === "steer-auto" || prompt === "steer-lifecycle") {
    yield { kind: "text_delta", text: "First reply complete" };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  if (prompt === "steer-foreground") {
    const ready = join(ctx.cwd, "foreground-ready");
    const release = join(ctx.cwd, "foreground-release");
    const script = `const f=require('node:fs');f.writeFileSync(${JSON.stringify(ready)},String(process.pid));const w=f.watch(${JSON.stringify(ctx.cwd)},()=>{if(f.existsSync(${JSON.stringify(release)})){w.close();process.stdout.write('foreground done')}});`;
    yield {
      kind: "tool_call_complete",
      id: "steer-tool",
      name: "Bash",
      input: {
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
        timeout: 120000,
      },
    };
  } else {
    yield {
      kind: "tool_call_complete",
      id: "steer-tool",
      name: "Read",
      input: { file_path: join(ctx.cwd, "boundary.txt") },
    };
  }
  yield { kind: "message_stop", stop_reason: "tool_calls" };
}
