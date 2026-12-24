import { join } from "node:path";
import { registerRuntimeModel, resetRuntimeModelsForTests } from "@/engine/model/catalog.ts";
import { PROVIDERS } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";

export const TURN_MODEL = "fixture-model";

/** Every request the session's model received, as the messages it was sent. */
export const modelRequests: Message[][] = [];

/** What a helper started by a `delegate` prompt answers. */
export const HELPER_ANSWER = "Done: check the placeholder";
/** What the session's model says once a helper's outcome reaches it. */
export const OUTCOME_ANSWER = "The placeholder check passed.";

let helperGate = Promise.withResolvers<void>();
let restoreDescriptor: (() => void) | undefined;

/** Lets the helper a `delegate` prompt started answer; the next one waits again. */
export function releaseHelper(): void {
  helperGate.resolve();
  helperGate = Promise.withResolvers<void>();
}

/**
 * The session's own model on Codex, in this process and without a network: a prompt that
 * starts with `write` asks to write a file in the session folder and one that starts with
 * `run` asks to run a shell command that writes one, each waiting on a permission; then,
 * as for any other prompt, it answers `Done: <prompt>`. A prompt that starts with `delegate`
 * says a first sentence and starts a helper in the background, whose own prompt waits for
 * `releaseHelper`; a request that carries a helper's outcome is answered `OUTCOME_ANSWER`.
 */
export function registerConversationTurnFixture(): void {
  registerRuntimeModel({
    provider: "codex",
    id: TURN_MODEL,
    displayName: "Fixture model",
    contextWindow: 200_000,
    efforts: [],
    defaultEffort: null,
  });
  const base = providers.get("codex");
  const requests = new WeakMap<object, Message[]>();
  providers.register({
    ...base,
    composeMessages: (_composed, history) => history,
    translateRequest: (ctx, messages, tools) => {
      requests.set(ctx, messages);
      modelRequests.push(messages);
      return base.translateRequest(ctx, messages, tools);
    },
    startStreamAttempt: (ctx) => ({
      abort: () => {},
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        const blocks = (requests.get(ctx) ?? [])
          .filter((message) => message.role === "user")
          .flatMap((message) => message.content);
        const prompt =
          blocks
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .findLast((text) => !text.startsWith("<")) ?? "";
        // A call record is the software's own tool pair, not a result of a call the model made.
        const answered = blocks.some(
          (block) =>
            block.type === "tool_result" && !block.tool_use_id.startsWith("voicecallrecord_"),
        );
        const outcome = (requests.get(ctx) ?? [])
          .findLast((message) => message.role === "user")
          ?.content.some(
            (block) => block.type === "text" && block.text.includes("<task-notification>"),
          );
        if (prompt === "check the placeholder") await helperGate.promise;
        yield { kind: "message_start", id: crypto.randomUUID() };
        if (outcome) {
          yield { kind: "text_delta", text: OUTCOME_ANSWER };
          yield { kind: "message_stop", stop_reason: "end_turn" };
          return;
        }
        if (prompt.startsWith("delegate")) {
          yield { kind: "text_delta", text: answered ? "Started." : "Starting on it." };
          if (!answered) {
            yield {
              kind: "tool_call_complete",
              id: "tool-agent",
              name: "Agent",
              input: {
                description: "placeholder check",
                prompt: "check the placeholder",
                run_in_background: true,
              },
            };
          }
          yield { kind: "message_stop", stop_reason: answered ? "end_turn" : "tool_calls" };
          return;
        }
        if (prompt.startsWith("run") && !answered) {
          yield {
            kind: "tool_call_complete",
            id: "tool-run",
            name: "Bash",
            input: { command: `printf ran > ${JSON.stringify(join(ctx.cwd, "spoken-check.txt"))}` },
          };
          yield { kind: "message_stop", stop_reason: "tool_calls" };
          return;
        }
        if (prompt.startsWith("write") && !answered) {
          yield {
            kind: "tool_call_complete",
            id: "tool-write",
            name: "Write",
            input: { file_path: join(ctx.cwd, "spoken.txt"), content: "placeholder\n" },
          };
          yield { kind: "message_stop", stop_reason: "tool_calls" };
          return;
        }
        yield { kind: "text_delta", text: `Done: ${prompt}` };
        yield { kind: "message_stop", stop_reason: "end_turn" };
      })(),
    }),
  });
  const descriptor = PROVIDERS.find((entry) => entry.plugin.id === "codex");
  if (descriptor) {
    const original = descriptor.plugin;
    descriptor.plugin = providers.get("codex");
    restoreDescriptor = () => {
      descriptor.plugin = original;
    };
  }
}

/** Puts the catalog and the Codex provider back as they were before the fixture, for the files that run next. */
export function removeConversationTurnFixture(): void {
  restoreDescriptor?.();
  restoreDescriptor = undefined;
  providers.removeOverride("codex");
  resetRuntimeModelsForTests();
  modelRequests.length = 0;
}
