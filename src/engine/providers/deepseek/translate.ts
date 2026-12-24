import { parseModelId } from "@/engine/model/catalog.ts";
import { isVisionCapable, stripNonVisionImages } from "@/engine/model/facts/capabilities.ts";
import { isDeepseekV4 } from "@/engine/model/facts/model-family.ts";
import { userIdMetadata } from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import {
  translateRequestAnthropic,
  translateResponseAnthropic,
} from "@/engine/providers/anthropic/translate.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const DEEPSEEK_MAX_OUTPUT_TOKENS = 393_216;

export function translateRequestDeepseek(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  const wireInputMessages = isVisionCapable(ctx.provider, ctx.model)
    ? messages
    : stripNonVisionImages(messages);
  const body = translateRequestAnthropic(ctx, wireInputMessages, tools) as Record<string, unknown>;
  const { base } = parseModelId(ctx.model);
  if (isDeepseekV4(base)) {
    body.max_tokens = DEEPSEEK_MAX_OUTPUT_TOKENS;
  }
  // The shared builder stamps the Anthropic account and device; another vendor never receives them.
  body.metadata = { user_id: userIdMetadata(ctx.sessionId) };
  const thinkingDisabled = ctx.disableThinking === true;
  if (thinkingDisabled) {
    body.thinking = { type: "disabled" };
    const output = body.output_config;
    if (output && typeof output === "object" && !Array.isArray(output)) {
      delete (output as Record<string, unknown>).effort;
    }
  } else {
    body.messages = withThinkingOnEveryAssistantTurn(body.messages);
  }
  return body;
}

/**
 * In thinking mode the endpoint rejects an assistant turn without a thinking block while
 * its tool loop is still open. A turn whose reasoning was dropped (another provider's, or
 * none) gets an empty unsigned block; the foreign reasoning itself never goes out.
 */
function withThinkingOnEveryAssistantTurn(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((msg: { role?: unknown; content?: unknown }) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    const blocks = msg.content as { type?: unknown }[];
    if (blocks.some((block) => block.type === "thinking")) return msg;
    return { ...msg, content: [{ type: "thinking", thinking: "" }, ...blocks] };
  });
}

export const translateResponseDeepseek = translateResponseAnthropic;
