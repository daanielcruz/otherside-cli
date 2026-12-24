import { parseModelId } from "@/engine/model/catalog.ts";
import {
  buildCompatMessages,
  compatResponseTranslator,
  tagLastToolCache,
  userIdMetadata,
} from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import { usageFromAnthropic } from "@/engine/providers/_shared/usage.ts";
import { asEffortLevel } from "@/kernel/std/types/effort.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const MINIMAX_M3_MAX_OUTPUT_TOKENS = 128_000;
const MINIMAX_DEFAULT_MAX_OUTPUT_TOKENS = 131_072;

function minimaxWireModel(modelBase: string): string {
  switch (modelBase) {
    case "minimax-m3.1-flash-preview":
    case "minimax-m3.1-flash":
      return "MiniMax-M3.1-Flash";
    case "minimax-m3":
      return "MiniMax-M3";
    default:
      return modelBase;
  }
}

function minimaxMaxOutputTokens(model: string): number {
  if (model === "MiniMax-M3" || model === "MiniMax-M3.1-Flash") {
    return MINIMAX_M3_MAX_OUTPUT_TOKENS;
  }
  return MINIMAX_DEFAULT_MAX_OUTPUT_TOKENS;
}

export function translateRequestMinimax(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  const model = minimaxWireModel(parseModelId(ctx.model).base);
  const { system, out } = buildCompatMessages(messages, ctx);

  const body: Record<string, unknown> = {
    model,
    messages: out,
    max_tokens: minimaxMaxOutputTokens(model),
    stream: true,
    metadata: { user_id: userIdMetadata(ctx.sessionId) },
  };
  if (model === "MiniMax-M3.1-Flash") {
    body.thinking = { type: "adaptive" };
    body.output_config = { effort: asEffortLevel(ctx.effort) ?? "max" };
  }
  if (model === "MiniMax-M3" && ctx.disableThinking !== true) {
    body.thinking = { type: "adaptive" };
  }
  if (system && system.length > 0) body.system = system;
  if (tools && tools.length > 0) body.tools = tagLastToolCache(tools);
  return body;
}

// Disjoint prompt counters, as Anthropic's own API reports them: requests that
// read more from cache than they send fresh show cache_read is not a subset of
// input_tokens here.
export const translateResponseMinimax = compatResponseTranslator({
  usage: usageFromAnthropic,
  endpointLabel: "minimax/anthropic/messages",
});
