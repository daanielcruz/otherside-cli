import { join } from "node:path";
import { completeTask, startTask } from "@/engine/background/tasks/background.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

process.on("message", (message: unknown) => {
  if (
    !isRecord(message) ||
    message.kind !== "activity-idle" ||
    typeof message.sessionId !== "string"
  )
    return;
  const task = startTask({
    parentToolCallId: "idle-agent-tool",
    agentName: "Idle worker",
    agentId: "general-purpose",
    description: "Idle completion",
    sessionId: message.sessionId,
    isBackgrounded: true,
  });
  setTimeout(() => completeTask(task.id, { content: "Idle work finished", isError: false }), 100);
});

function tool(id: string, name: string, input: unknown): ProviderEvent {
  return { kind: "tool_call_complete", id, name, input };
}

function agent(id: string, prompt: string): ProviderEvent {
  return tool(id, "Agent", {
    subagent_type: "general-purpose",
    description: "Activity worker",
    prompt,
    model: "acp-test-model",
    run_in_background: prompt === "activity-worker-capture",
  });
}

async function waitForAbort(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) =>
    signal?.addEventListener("abort", () => resolve(), { once: true }),
  );
}

export async function* activityStream(
  ctx: RequestContext,
  input: { prompt: string; blocks: ContentBlock[] },
): AsyncGenerator<ProviderEvent> {
  const { prompt, blocks } = input;
  const id = `tool-${prompt}`;
  const hasResult = blocks.some(
    (block) => block.type === "tool_result" && block.tool_use_id === id,
  );
  if (prompt === "activity-worker-fail") {
    await Bun.sleep(150);
    throw new Error("Activity worker failed");
  }
  if (prompt.startsWith("activity-worker")) {
    yield { kind: "thinking_delta", text: "PRIVATE_ACTIVITY_REASONING" };
    if (prompt === "activity-worker-retry") {
      yield {
        kind: "retry_status",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 200,
        reason: "fixture retry",
      };
      await Bun.sleep(300);
    }
    if (prompt === "activity-worker-quota") {
      yield {
        kind: "quota_exhausted",
        provider: ctx.provider,
        model: ctx.model,
        resetEpochMs: 4e12,
        message: "Fixture quota exhausted",
        reason: "quota",
      };
      return;
    }
    if (prompt === "activity-worker-capture") {
      yield { kind: "text_delta", text: "Fixture agent running" };
      await waitForAbort(ctx.abortSignal);
      return;
    }
    for (let index = 0; index < 100; index++)
      yield { kind: "text_delta", text: `progress-${index} ` };
    yield { kind: "usage", inputTokens: 11, outputTokens: 7 };
    await Bun.sleep(200);
    yield { kind: "text_delta", text: "Worker finished" };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  if (!hasResult) {
    if (prompt === "activity-http-start") {
      const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(ctx.cwd, "fixture-http.cjs"))}`;
      yield tool(id, "Bash", {
        command: `exec ${command}`,
        run_in_background: true,
        description: "Start local fixture HTTP server",
      });
    }
    if (prompt === "activity-http-fetch" || prompt === "activity-http-stop")
      yield tool(id, "Bash", {
        command: `${JSON.stringify(process.execPath)} ${JSON.stringify(join(ctx.cwd, "fixture-client.cjs"))} ${prompt.endsWith("stop") ? "close" : "check"}`,
        description: "Request local fixture HTTP server",
      });
    if (prompt === "activity-agent") yield agent(id, "activity-worker");
    if (prompt === "activity-failure") yield agent(id, "activity-worker-fail");
    if (prompt === "activity-retry") yield agent(id, "activity-worker-retry");
    if (prompt === "activity-quota") yield agent(id, "activity-worker-quota");
    if (prompt === "activity-command") yield tool(id, "Skill", { skill: "dream" });
    if (prompt === "activity-nested") yield agent(id, "activity-nested-child");
    if (prompt === "activity-nested-child") yield agent(id, "activity-worker");
    if (prompt === "activity-shell" || prompt === "activity-capture") {
      const release = join(ctx.cwd, "release-shell");
      const script = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(join(ctx.cwd, "activity.pid"))},String(process.pid));setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){console.log('Shell finished');process.exit(0)}},25)`;
      yield tool(id, "Bash", {
        command: `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
        run_in_background: true,
        description: "Activity shell",
      });
      if (prompt === "activity-capture") yield agent(`${id}-agent`, "activity-worker-capture");
    }
    if (prompt === "activity-workflow")
      yield tool(id, "Workflow", {
        script:
          'export const meta = { name: "activity-flow", description: "Activity workflow", phases: [{ title: "Inspect" }, { title: "Verify" }] }; phase("Inspect"); await agent("activity-worker", {label:"Inspector", model:"acp-test-model"}); phase("Verify"); await agent("activity-worker", {label:"Verifier", model:"acp-test-model"}); return "Workflow finished";',
      });
    if (prompt === "activity-enter") yield tool(id, "EnterWorktree", { name: "activity" });
    if (prompt === "activity-exit") yield tool(id, "ExitWorktree", { action: "keep" });
    if (prompt === "activity-cd") yield tool(id, "Bash", { command: "cd child" });
    if (prompt === "activity-write-session" || prompt === "activity-write-process") {
      const folder = prompt === "activity-write-session" ? ctx.cwd : process.cwd();
      yield tool(id, "Bash", {
        command: `echo written > ${JSON.stringify(join(folder, "sandbox-write.txt"))}`,
        description: "Write inside a folder",
      });
    }
    yield { kind: "message_stop", stop_reason: "tool_calls" };
    return;
  }
  yield { kind: "text_delta", text: "Activity launched" };
  yield { kind: "message_stop", stop_reason: "end_turn" };
}
