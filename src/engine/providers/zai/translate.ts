import { parseModelId } from "@/engine/model/catalog.ts";
import { isVisionCapable, stripNonVisionImages } from "@/engine/model/facts/capabilities.ts";
import {
  buildCompatMessages,
  compatResponseTranslator,
} from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import { usageFromAnthropic } from "@/engine/providers/_shared/usage.ts";
import { buildZaiEnvelope } from "@/engine/providers/zai/envelope.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

// The endpoint runs its own tool search when a declared tool is named
// ToolSearch, and then keeps every other declared schema out of the model's
// prompt. Ours travels under another name so every declaration reaches it.
const TOOL_SEARCH_NAME = "ToolSearch";
const TOOL_SEARCH_WIRE_NAME = "FindTools";

export function translateRequestZai(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  const parsed = parseModelId(ctx.model);
  const wireInputMessages = isVisionCapable(ctx.provider, ctx.model)
    ? messages
    : stripNonVisionImages(messages);
  // composeZaiMessages already placed cache_control in the correct shape and
  // spots (consolidated system blocks, trailing user block) — this is a pure
  // wire-shape split, no cache re-derivation needed.
  const { system: wireSystem, out: wireMessages } = buildCompatMessages(wireInputMessages, ctx);
  return buildZaiEnvelope({
    ctx,
    modelBase: parsed.base,
    wireSystem,
    wireMessages: wireMessages.map((message) => ({
      ...message,
      content: message.content.map(wireToolCall),
    })),
    tools: tools.map(wireToolDeclaration),
  });
}

function wireToolDeclaration(tool: unknown): unknown {
  if (!isRecord(tool) || tool.name !== TOOL_SEARCH_NAME) return tool;
  return { ...tool, name: TOOL_SEARCH_WIRE_NAME };
}

function wireToolCall<Block extends { type: string; name?: unknown }>(block: Block): Block {
  if (block.type !== "tool_use" || block.name !== TOOL_SEARCH_NAME) return block;
  return { ...block, name: TOOL_SEARCH_WIRE_NAME };
}

// Disjoint prompt counters, as Anthropic's own API reports them: requests that
// read more from cache than they send fresh show cache_read is not a subset of
// input_tokens here.
const translateCompatResponseZai = compatResponseTranslator({
  usage: usageFromAnthropic,
  endpointLabel: "zai/anthropic/messages",
});

export async function* translateResponseZai(
  raw: AsyncIterable<Uint8Array>,
): AsyncIterable<ProviderEvent> {
  for await (const event of translateCompatResponseZai(raw)) {
    yield withRuntimeToolName(event);
  }
}

function withRuntimeToolName(event: ProviderEvent): ProviderEvent {
  if (event.kind !== "tool_call_start" && event.kind !== "tool_call_complete") return event;
  if (event.name !== TOOL_SEARCH_WIRE_NAME) return event;
  return { ...event, name: TOOL_SEARCH_NAME };
}
