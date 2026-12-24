import { join } from "node:path";
import { completeTask, startTask } from "@/engine/background/tasks/background.ts";
import { registerRuntimeModel } from "@/engine/model/catalog.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { bootstrapLlmApiRegistry, PROVIDERS } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import { getProcessBroker } from "@/store/app-store/broker.ts";

// Preload only with a disposable HOME and its config/ and sessions/ directories.
// Fake xAI and Anthropic credentials use the normal availability signal.
const fixtureHome = process.env.HOME;
if (
  process.env.NODE_ENV !== "test" ||
  !fixtureHome ||
  process.env.OTHERSIDE_CONFIG_DIR !== join(fixtureHome, "config") ||
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR !== join(fixtureHome, "sessions")
)
  throw new Error("The ACP fixture requires an isolated test home, config and sessions directory.");
const { replayStream } = await import("./replay-fixture.ts");
if (process.env.OTHERSIDE_ACP_REWIND_FIXTURE === "1") await import("./rewind-fixture.ts");
if (process.env.OTHERSIDE_ACP_PROMPT_HOOK_FIXTURE === "1") await import("./prompt-hook-fixture.ts");
if (process.env.OTHERSIDE_ACP_QUOTA_FIXTURE === "1") await import("./quota-fixture.ts");
if (process.env.OTHERSIDE_ACP_USAGE_RESET_FIXTURE === "1") await import("./usage-reset-fixture.ts");
if (process.env.OTHERSIDE_ACP_CONTEXT_FIXTURE === "1") await import("./context-fixture.ts");
await Promise.all([
  saveFor("xai", { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: 4e12 }),
  saveFor("anthropic", { apiKey: "test-api-key" }),
]);

async function changeRouteCredential(command: unknown): Promise<void> {
  if (command === "route-sign-in")
    await saveFor("codex", {
      accessToken: "test-access",
      refreshToken: "test-refresh",
      expiresAt: 4e12,
    });
  if (command === "route-sign-out") await deleteFor("codex");
}

process.on("message", (message: unknown) => {
  void changeRouteCredential(message).catch((error: unknown) => {
    process.stderr.write(`Fixture credential change failed: ${String(error)}\n`);
    process.exitCode = 1;
  });
});

if (process.env.OTHERSIDE_ACP_ACCOUNT_FIXTURE === "1") await import("./account-fixture.ts");
if (process.env.OTHERSIDE_ACP_MCP_SIGN_IN_FIXTURE === "1") await import("./mcp-sign-in-fixture.ts");

bootstrapLlmApiRegistry();
for (const provider of ["xai", "anthropic", "codex"] satisfies ProviderId[]) {
  registerRuntimeModel({
    provider,
    id: "acp-test-model",
    displayName: "Test model",
    contextWindow: 200_000,
    efforts: [],
    defaultEffort: null,
  });
  for (const model of [
    {
      id: "acp-test-reasoning",
      aliases: ["acp-test-reasoning-alias"],
      efforts: [...EFFORT_LEVEL_VALUES],
      defaultEffort: "high" as const,
    },
    {
      id: "acp-test-compact",
      efforts: EFFORT_LEVEL_VALUES.filter((level) => level !== "xhigh"),
      defaultEffort: "medium" as const,
    },
  ])
    registerRuntimeModel({
      provider,
      ...model,
      displayName: model.id,
      contextWindow: 200_000,
    });
  const base = providers.get(provider);
  let harness: ComposedHarness | null = null;
  const requests = new WeakMap<
    object,
    { messages: Message[]; harness: ComposedHarness | null; tools: unknown[] }
  >();
  const asyncTasks = new Set<string>();
  const retried = new WeakSet<object>();
  providers.register({
    ...base,
    composeMessages: (composed, history) => {
      harness = composed;
      return history;
    },
    translateRequest: (ctx, messages, tools) => {
      const body = base.translateRequest(ctx, messages, tools);
      if (typeof body !== "object" || body === null)
        throw new Error("Expected a fixture request body");
      requests.set(ctx, { messages, harness, tools });
      harness = null;
      return body;
    },
    startStreamAttempt: (ctx, body) => ({
      abort: () => {},
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        const request = requests.get(ctx);
        if (!request) throw new Error("Missing fixture request");
        const { messages } = request;
        process.send?.({
          kind: "provider-request",
          ...request,
          body,
          route: `${ctx.provider}/${ctx.model}`,
          effort: ctx.effort,
          disableThinking: ctx.disableThinking,
        });
        const blocks = messages
          .filter((message) => message.role === "user")
          .flatMap((message) => message.content);
        const prompt =
          blocks
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .findLast((text) =>
              /^(hello|hold|write|refuse|retry|route|edit|list-agents|pair|shell|mcp|limit|fail|async|ask|activity|steer|replay|investigate|servers|context)/.test(
                text,
              ),
            ) ?? "hello";
        await changeRouteCredential(prompt);
        if (prompt === "hello") console.log("Mock provider diagnostic");
        yield { kind: "message_start", id: crypto.randomUUID() };
        if (ctx.requestRole === "title") {
          yield { kind: "text_delta", text: JSON.stringify({ title: "Fixture session title" }) };
          yield { kind: "message_stop", stop_reason: "end_turn" };
          return;
        }
        if (prompt.startsWith("replay")) {
          yield* replayStream(ctx, prompt, blocks);
          return;
        }
        if (prompt.startsWith("context")) {
          const { contextStream } = await import("./context-fixture.ts");
          yield* contextStream(ctx, prompt, blocks);
          return;
        }
        if (prompt.startsWith("steer")) {
          const { steeringStream } = await import("./steering-fixture.ts");
          yield* steeringStream(ctx, prompt, blocks);
          return;
        }
        if (prompt.startsWith("investigate")) {
          const { investigationStream } = await import("./investigation-fixture.ts");
          yield* investigationStream(prompt, blocks);
          return;
        }
        if (prompt.startsWith("servers")) {
          const { serversStream } = await import("./mcp-servers-fixture.ts");
          yield* serversStream({ prompt, blocks });
          return;
        }
        if (prompt.startsWith("activity")) {
          const { activityStream } = await import("./activity-fixture.ts");
          yield* activityStream(ctx, { prompt, blocks });
          return;
        }
        if (prompt.startsWith("hold")) {
          const stop =
            prompt === "hold-selection"
              ? getProcessBroker()?.subscribe((state) => {
                  if (state.effort === "low")
                    getProcessBroker()?.dispatch({ kind: "set_effort", effort: "high" });
                })
              : undefined;
          yield { kind: "text_delta", text: "Waiting" };
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal?.aborted) return resolve();
            ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          stop?.();
          return;
        }
        if (prompt === "retry" && !retried.has(ctx)) {
          retried.add(ctx);
          yield { kind: "text_delta", text: "discarded attempt" };
          throw new ProviderHttpError({
            provider: ctx.provider,
            status: 503,
            body: "Temporary service failure",
          });
        }
        if (prompt === "refuse-error")
          throw new ProviderHttpError({
            provider: ctx.provider,
            status: 400,
            body: JSON.stringify({
              error: {
                message: "This request violates usage guidelines.",
                type: "invalid_request_error",
              },
            }),
          });
        if (prompt === "refuse" || prompt === "refuse-text") {
          if (prompt === "refuse-text")
            yield { kind: "text_delta", text: "This request was declined by the provider." };
          yield {
            kind: "message_stop",
            stop_reason: "refusal",
            refusal: "This request was declined by the provider.",
          };
          return;
        }
        if (prompt === "async") {
          if (!asyncTasks.has(ctx.sessionId)) {
            asyncTasks.add(ctx.sessionId);
            const task = startTask({
              parentToolCallId: "async-tool",
              agentName: "worker",
              isBackgrounded: true,
              sessionId: ctx.sessionId,
            });
            setTimeout(() => completeTask(task.id, { content: "done", isError: false }), 25);
            yield { kind: "text_delta", text: "Started background work" };
          } else yield { kind: "text_delta", text: "async complete" };
          yield { kind: "message_stop", stop_reason: "end_turn" };
          return;
        }
        if (prompt === "fail") throw new Error("Deterministic provider failure");
        if (prompt === "limit") {
          yield { kind: "text_delta", text: "Incomplete output." };
          yield { kind: "message_stop", stop_reason: "max_tokens" };
          return;
        }
        const id = `tool-${prompt}`;
        const hasResult = (toolId: string): boolean =>
          blocks.some((block) => block.type === "tool_result" && block.tool_use_id === toolId);
        if (prompt.startsWith("ask")) {
          if (!hasResult(id)) {
            const runtime = {
              header: "Runtime",
              question: "Which runtime?",
              options: [
                { label: "Bun", description: "Run with Bun" },
                { label: "Node", description: "Run with Node" },
              ],
              multiSelect: false,
            };
            const checks = {
              header: "Checks",
              question: "Which checks?",
              options: [
                { label: "Lint", description: "Check formatting" },
                { label: "Types", description: "Check types" },
                { label: "Tests", description: "Run tests" },
              ],
              multiSelect: true,
            };
            let questions = [runtime];
            if (prompt === "ask-many") questions = [runtime, checks];
            if (prompt === "ask-multi") questions = [checks];
            yield {
              kind: "tool_call_complete",
              id,
              name: "AskUserQuestion",
              input: { questions },
            };
            yield { kind: "message_stop", stop_reason: "tool_calls" };
            return;
          }
          const result = blocks.findLast(
            (block) => block.type === "tool_result" && block.tool_use_id === id,
          );
          yield { kind: "text_delta", text: JSON.stringify(result) };
          yield { kind: "message_stop", stop_reason: "end_turn" };
          return;
        }
        if (prompt === "edit") {
          const filePath = join(ctx.cwd, "edit.txt");
          if (!hasResult(`${id}-read`)) {
            yield {
              kind: "tool_call_complete",
              id: `${id}-read`,
              name: "Read",
              input: { file_path: filePath },
            };
            yield { kind: "message_stop", stop_reason: "tool_calls" };
            return;
          }
          if (!hasResult(id)) {
            yield {
              kind: "tool_call_complete",
              id,
              name: "Edit",
              input: { file_path: filePath, old_string: "before", new_string: "after" },
            };
            yield { kind: "message_stop", stop_reason: "tool_calls" };
            return;
          }
        }
        if (prompt === "pair" && !hasResult(`${id}-first`)) {
          for (const order of ["first", "second"]) {
            yield {
              kind: "tool_call_complete",
              id: `${id}-${order}`,
              name: "Write",
              input: { file_path: join(ctx.cwd, `${order}.txt`), content: `${order}\n` },
            };
          }
          yield { kind: "message_stop", stop_reason: "tool_calls" };
          return;
        }
        if (prompt === "shell" && !hasResult(id)) {
          const script = `require('node:fs').writeFileSync(${JSON.stringify(join(ctx.cwd, "owned.pid"))}, String(process.pid));setInterval(() => {}, 1000);`;
          yield {
            kind: "tool_call_complete",
            id,
            name: "Bash",
            input: {
              command: `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
              timeout: 120000,
            },
          };
          yield { kind: "message_stop", stop_reason: "tool_calls" };
          return;
        }
        if ((prompt === "mcp" || prompt === "list-agents") && !hasResult(id)) {
          yield {
            kind: "tool_call_complete",
            id,
            name: prompt === "mcp" ? "mcp__test__ping" : "ListAgents",
            input: {},
          };
          yield { kind: "message_stop", stop_reason: "tool_calls" };
          return;
        }
        if (
          messages.some(
            (message) =>
              message.role === "assistant" &&
              message.content.some(
                (block) => block.type === "text" && block.text.includes("declined by the provider"),
              ),
          )
        )
          throw new Error("Refusal leaked into model context");
        if (
          prompt.startsWith("write") &&
          !blocks.some((block) => block.type === "tool_result" && block.tool_use_id === id)
        ) {
          yield { kind: "tool_call_start", id, name: "Write" };
          yield {
            kind: "tool_call_complete",
            id,
            name: "Write",
            input: { file_path: join(ctx.cwd, `${prompt}.txt`), content: "actual file content\n" },
          };
          yield { kind: "message_stop", stop_reason: "tool_calls" };
          return;
        }
        yield { kind: "thinking_delta", text: "Considering the request." };
        yield {
          kind: "text_delta",
          text: prompt === "route" ? `${ctx.provider}/${ctx.model}` : "Hello ",
        };
        yield { kind: "text_delta", text: "world" };
        yield {
          kind: "usage",
          inputTokens: 12,
          outputTokens: 3,
          cacheReadInputTokens: 2,
          cacheCreationInputTokens: 0,
          thoughtTokens: 1,
          contextTokens: 15,
        };
        yield { kind: "message_stop", stop_reason: "end_turn" };
      })(),
    }),
  });
  const descriptor = PROVIDERS.find((entry) => entry.plugin.id === provider);
  if (descriptor) descriptor.plugin = providers.get(provider);
}
