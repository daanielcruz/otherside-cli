import {
  defaultEffortForModel,
  effortLevelsForModel,
  findModel,
  parseModelId,
} from "@/engine/model/catalog.ts";
import {
  buildCompatMessages,
  compatResponseTranslator,
  tagLastToolCache,
  userIdMetadata,
} from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import { remainingContextTokens } from "@/engine/providers/_shared/context-room.ts";
import { usageFromAnthropicPromptTotal } from "@/engine/providers/_shared/usage.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// The coding endpoint counts the cached prefix inside `input_tokens`: a hit
// reports the whole prompt there and names the same tokens again under
// cache_read, so the fresh share is the remainder.
export const translateResponseKimi = compatResponseTranslator({
  usage: usageFromAnthropicPromptTotal,
  endpointLabel: "kimi/coding/messages",
});

export function translateRequestKimi(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  const parsed = parseModelId(ctx.model);
  const { system, out } = buildCompatMessages(messages, ctx);

  const body: Record<string, unknown> = {
    model: parsed.base,
    messages: out,
    stream: true,
    metadata: { user_id: userIdMetadata(ctx.sessionId) },
  };
  const window = findModel({ provider: ctx.provider, model: parsed.base })?.contextWindow;
  if (window && window > 0) {
    body.max_tokens = Math.max(
      1,
      remainingContextTokens({ contextWindow: window, messages, tools }),
    );
  }
  if (system && system.length > 0) body.system = system;
  if (tools && tools.length > 0) body.tools = tagLastToolCache(tools);
  if (ctx.disableThinking !== true) {
    const supportedEfforts = effortLevelsForModel({ provider: ctx.provider, model: parsed.base });
    const effort =
      ctx.effort ?? defaultEffortForModel({ provider: ctx.provider, model: parsed.base });
    body.thinking = { type: "enabled" };
    if (effort !== null && supportedEfforts.includes(effort)) {
      body.output_config = { effort };
    }
  }
  return body;
}
