import type { ProviderRequest } from "@/engine/contract/types.ts";
import {
  buildCompatMessages,
  withLastToolEphemeralCache,
  withTrailingEphemeralCache,
} from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import { thinkingProvenance } from "@/engine/providers/_shared/thinking-provenance.ts";
import { bedrockStreamException } from "@/engine/providers/anthropic/bedrock/errors.ts";
import { decodeEventStream } from "@/engine/providers/anthropic/bedrock/event-stream.ts";
import { BEDROCK_ANTHROPIC_VERSION } from "@/engine/providers/anthropic/bedrock/transport.ts";
import {
  CONTEXT_1M_BETA,
  INTERLEAVED_THINKING_BETA,
  requestUsesDeferredToolLoading,
  TOOL_SEARCH_TOOL_BETA,
} from "@/engine/providers/anthropic/betas.ts";
import { maxOutputTokensForModel } from "@/engine/providers/anthropic/envelope.ts";
import { translateResponseAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { messagesToChat, toolsToChat } from "@/engine/providers/openai/envelope.ts";
import { translateResponse as translateChatResponse } from "@/engine/providers/openai/translate.ts";
import { clampEffortLevel, type EffortLevel } from "@/kernel/std/types/effort.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { BEDROCK_PROVIDER, familyFor, findRoute, routeFor } from "./routes.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function selectedEffort(ctx: RequestContext): EffortLevel | null {
  if (ctx.disableThinking === true) return null;
  const route = routeFor(ctx.model);
  const candidate = ctx.effort ?? route.defaultEffort;
  return candidate !== null ? clampEffortLevel(route.efforts, candidate) : null;
}

function glmReasoningEffort(effort: EffortLevel): "low" | "high" | "highest" {
  if (effort === "low") return "low";
  if (effort === "high") return "high";
  return "highest";
}

function anthropicScopedMessages(messages: Message[]): Message[] {
  return messages.map((msg) => {
    if (msg.role !== "assistant") return msg;
    const content = msg.content.filter((block) => {
      if (block.type !== "thinking") return true;
      if (!block.signature) return false;
      const produced = thinkingProvenance(block, msg);
      if (produced.producedBy !== BEDROCK_PROVIDER || produced.producedModel === undefined) {
        return false;
      }
      const route = findRoute(produced.producedModel);
      return (
        route?.family === "anthropic" ||
        produced.producedModel.includes(".anthropic.") ||
        produced.producedModel.startsWith("claude-")
      );
    });
    return content.length === msg.content.length ? msg : { ...msg, content };
  });
}

const LOOKAROUND_REGEX = /\(\?[=!<]/;

function stripUnsupportedRegexLookaround(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripUnsupportedRegexLookaround);
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "pattern" && typeof value === "string" && LOOKAROUND_REGEX.test(value)) continue;
    out[key] = stripUnsupportedRegexLookaround(value);
  }
  return out;
}

function bedrockChatTools(tools: unknown[]): unknown[] {
  return toolsToChat(tools).map(stripUnsupportedRegexLookaround);
}

export function translateRequest(ctx: RequestContext, messages: Message[], tools: unknown[]) {
  const model = ctx.model;
  const route = routeFor(model);
  const family = route.family;
  const effort = selectedEffort(ctx);
  if (family === "anthropic") {
    const { out, system } = buildCompatMessages(anthropicScopedMessages(messages), ctx);
    const cachedSystem = system ? withTrailingEphemeralCache(system) : undefined;
    const cachedMessages =
      out.length > 0
        ? [
            ...out.slice(0, -1),
            {
              ...out[out.length - 1]!,
              content: withTrailingEphemeralCache(out[out.length - 1]!.content),
            },
          ]
        : out;
    const anthropicBeta: string[] = [];
    if (route.contextWindow >= 1_000_000) anthropicBeta.push(CONTEXT_1M_BETA);
    if (effort !== null) anthropicBeta.push(INTERLEAVED_THINKING_BETA);
    if (requestUsesDeferredToolLoading({ tools })) anthropicBeta.push(TOOL_SEARCH_TOOL_BETA);
    return {
      anthropic_version: BEDROCK_ANTHROPIC_VERSION,
      ...(anthropicBeta.length > 0 ? { anthropic_beta: anthropicBeta } : {}),
      messages: cachedMessages,
      ...(cachedSystem ? { system: cachedSystem } : {}),
      max_tokens: maxOutputTokensForModel(model),
      ...(effort
        ? {
            thinking: {
              type: "adaptive",
              ...(ctx.suppressThinkingSummary ? {} : { display: "summarized" }),
            },
            output_config: { effort },
          }
        : {}),
      ...(tools.length > 0 ? { tools: withLastToolEphemeralCache(tools) } : {}),
    };
  }
  const reasoningEffort = effort
    ? family === "zai"
      ? glmReasoningEffort(effort)
      : effort
    : undefined;
  return {
    model,
    messages: messagesToChat(messages),
    stream: true,
    stream_options: { include_usage: true },
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(tools.length > 0
      ? { tools: bedrockChatTools(tools), tool_choice: "auto", parallel_tool_calls: true }
      : {}),
  };
}

async function* messagesEventsFromEventStream(
  raw: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  for await (const frame of decodeEventStream(raw)) {
    const messageType = frame.headers[":message-type"];
    const payload = textDecoder.decode(frame.payload);
    if (messageType === "exception") {
      throw bedrockStreamException(frame.headers[":exception-type"] ?? "", payload);
    }
    if (messageType === "error") {
      throw bedrockStreamException(
        frame.headers[":error-code"] ?? "",
        JSON.stringify({ message: frame.headers[":error-message"] ?? payload }),
      );
    }
    if (frame.headers[":event-type"] !== "chunk") continue;
    const chunk: unknown = JSON.parse(payload);
    if (!isRecord(chunk) || typeof chunk.bytes !== "string") continue;
    const event: unknown = JSON.parse(Buffer.from(chunk.bytes, "base64").toString("utf8"));
    yield textEncoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  }
}

export function translateResponse(raw: AsyncIterable<Uint8Array>, request: ProviderRequest) {
  if (familyFor(request.ctx.model) === "anthropic") {
    return translateResponseAnthropic(messagesEventsFromEventStream(raw), request);
  }
  return translateChatResponse(raw, request);
}
