import { admitSpeech } from "@/engine/contract/defaults/speech-audio.ts";
import type { ProviderRequest } from "@/engine/contract/types.ts";
import { canSendPdfNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import {
  buildCompatMessages,
  withLastToolEphemeralCache,
  withTrailingEphemeralCache,
} from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import {
  buildGeminiRequest,
  translateGeminiResponse,
} from "@/engine/providers/_shared/gemini-wire.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { thinkingProvenance } from "@/engine/providers/_shared/thinking-provenance.ts";
import { maxOutputTokensForModel } from "@/engine/providers/anthropic/envelope.ts";
import { translateResponseAnthropic } from "@/engine/providers/anthropic/translate.ts";
import { translateResponseCodex } from "@/engine/providers/codex/stream.ts";
import { statelessResponsesFields } from "@/engine/providers/codex/translate.ts";
import { messagesToChat, toolsToChat } from "@/engine/providers/openai/envelope.ts";
import { translateResponse as translateChatResponse } from "@/engine/providers/openai/translate.ts";
import { clampEffortLevel, type EffortLevel } from "@/kernel/std/types/effort.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { CLOUD_PROVIDER, findRoute, protocolFor, routeFor } from "./routes.ts";

const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";

function selectedEffort(ctx: RequestContext): EffortLevel | null {
  if (ctx.disableThinking === true) return null;
  const route = routeFor(ctx.model);
  const candidate = ctx.effort ?? route.defaultEffort;
  return candidate !== null ? clampEffortLevel(route.efforts, candidate) : null;
}

// Keep only signed thinking blocks produced by an Anthropic model on this
// provider so switching from Gemini, Meta or DeepSeek within Google Cloud
// never replays a foreign or unsigned thinking block to Vertex Claude.
function anthropicScopedMessages(messages: Message[]): Message[] {
  return messages.map((msg) => {
    if (msg.role !== "assistant") return msg;
    const content = msg.content.filter((block) => {
      if (block.type !== "thinking") return true;
      if (!block.signature) return false;
      const produced = thinkingProvenance(block, msg);
      if (produced.producedBy !== CLOUD_PROVIDER || produced.producedModel === undefined) {
        return false;
      }
      return (
        findRoute(produced.producedModel)?.protocol === "anthropic" ||
        produced.producedModel.startsWith("claude-")
      );
    });
    return content.length === msg.content.length ? msg : { ...msg, content };
  });
}

export function translateRequest(ctx: RequestContext, messages: Message[], tools: unknown[]) {
  const model = ctx.model;
  const route = routeFor(model);
  const effort = selectedEffort(ctx);
  switch (route.protocol) {
    case "google":
      return buildGeminiRequest({
        ctx,
        messages: admitSpeech(messages, { modelListens: false, mainConversation: false }),
        tools,
        thinkingConfig: {
          includeThoughts: true,
          ...(effort ? { thinkingLevel: effort.toUpperCase() } : {}),
        },
        framing: {
          replayThinking: true,
          signFinalText: true,
          supportsPdf: canSendPdfNatively(ctx.provider, ctx.model),
        },
      }).body;
    case "anthropic": {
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
      return {
        anthropic_version: VERTEX_ANTHROPIC_VERSION,
        messages: cachedMessages,
        ...(cachedSystem ? { system: cachedSystem } : {}),
        max_tokens: maxOutputTokensForModel(model),
        stream: true,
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
    case "meta":
      return {
        model,
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
        ...statelessResponsesFields(ctx, messages, tools),
        ...(effort ? { reasoning: { effort } } : {}),
      };
    case "openai":
      return {
        model: `${route.publisher}/${model}`,
        messages: messagesToChat(messages),
        stream: true,
        stream_options: { include_usage: true },
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(tools.length > 0
          ? { tools: toolsToChat(tools), tool_choice: "auto", parallel_tool_calls: true }
          : {}),
      };
  }
}

function httpFailure(status: number, body: string): never {
  throw new ProviderHttpError({ provider: CLOUD_PROVIDER, status, body });
}

export function translateResponse(raw: AsyncIterable<Uint8Array>, request: ProviderRequest) {
  switch (protocolFor(request.ctx.model)) {
    case "google":
      return translateGeminiResponse(raw, {
        onRateLimit: (body) => httpFailure(429, body),
        onHttpError: httpFailure,
      });
    case "anthropic":
      return translateResponseAnthropic(raw, request);
    case "meta":
      return translateResponseCodex(raw, request);
    case "openai":
      return translateChatResponse(raw, request);
  }
}
