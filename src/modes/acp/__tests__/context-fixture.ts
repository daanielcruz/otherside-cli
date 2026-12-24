import { registerRuntimeModel } from "@/engine/model/catalog.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

/** A main-thread request's usage, its fresh and cached prompt halves reported disjointly. */
export const CONTEXT_REQUEST = {
  inputTokens: 1_200,
  cacheReadInputTokens: 800,
  cacheCreationInputTokens: 300,
  outputTokens: 25,
};

/** A request whose prompt fills the 200k fixture window past the automatic compaction trigger. */
export const FULL_REQUEST = {
  inputTokens: 190_000,
  cacheReadInputTokens: 5_000,
  cacheCreationInputTokens: 0,
  outputTokens: 40,
};

/** A route with half the fixture window, offered to a session that switches models. */
export const SMALL_WINDOW = 100_000;
if (process.env.OTHERSIDE_ACP_CONTEXT_FIXTURE === "1")
  registerRuntimeModel({
    provider: "xai",
    id: "acp-test-small",
    displayName: "Small test model",
    contextWindow: SMALL_WINDOW,
    efforts: [],
    defaultEffort: null,
  });

const SUMMARY =
  "The user asked for context readings. The assistant answered each request and nothing remains open.";

/**
 * `context-turn` answers with `CONTEXT_REQUEST`, `context-full` with `FULL_REQUEST`, and
 * `context-agent` reports `CONTEXT_REQUEST` while delegating to a worker that reports its own usage.
 */
export async function* contextStream(
  ctx: RequestContext,
  prompt: string,
  blocks: ContentBlock[],
): AsyncGenerator<ProviderEvent> {
  if (ctx.isCompaction) {
    yield { kind: "text_delta", text: SUMMARY };
    yield { kind: "usage", inputTokens: 900, outputTokens: 30 };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  const id = `tool-${prompt}`;
  if (prompt === "context-agent") {
    if (blocks.some((block) => block.type === "tool_result" && block.tool_use_id === id)) {
      yield { kind: "text_delta", text: "Worker done" };
      yield { kind: "message_stop", stop_reason: "end_turn" };
      return;
    }
    yield { kind: "usage", ...CONTEXT_REQUEST };
    yield {
      kind: "tool_call_complete",
      id,
      name: "Agent",
      input: {
        subagent_type: "general-purpose",
        description: "Context worker",
        prompt: "activity-worker",
        model: "acp-test-model",
      },
    };
    yield { kind: "message_stop", stop_reason: "tool_calls" };
    return;
  }
  yield { kind: "text_delta", text: "Context answer" };
  yield { kind: "usage", ...(prompt === "context-full" ? FULL_REQUEST : CONTEXT_REQUEST) };
  yield { kind: "message_stop", stop_reason: "end_turn" };
}
