import type { ProviderRequest } from "@/engine/contract/types.ts";
import { streamErrorToHttpError } from "@/engine/providers/_shared/retry.ts";
import { toolArgumentsObject } from "@/engine/providers/_shared/streaming-json-repair.ts";
import { usageEvent } from "@/engine/providers/_shared/usage.ts";
import { buildChatBody } from "@/engine/providers/opencode-go/envelope.ts";
import { parseSse } from "@/kernel/std/stream/sse.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export { buildChatBody };

interface ChatDelta {
  role?: string;
  content?: string | null;
  refusal?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  reasoning_text?: string | null;
  reasoning_details?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

interface ChatChunk {
  id?: string;
  model?: string;
  error?: unknown;
  usage?: unknown;
  choices?: Array<{
    index?: number;
    delta?: ChatDelta;
    finish_reason?: string | null;
    usage?: unknown;
  }>;
}

interface ToolBuffer {
  id: string;
  name: string;
  args: string;
}

export function translateRequest(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  return buildChatBody(ctx, messages, tools);
}

/**
 * Translates OpenAI Chat Completions SSE chunks from OpenCode Go into internal
 * provider events, including reasoning channels, streaming tool calls, and
 * non-double-counted cache token accounting.
 */
export async function* translateResponse(
  raw: AsyncIterable<Uint8Array>,
  _request?: ProviderRequest,
): AsyncIterable<ProviderEvent> {
  const tools = new Map<number, ToolBuffer>();
  let started = false;
  let terminated = false;
  let stopReason = "stop";
  let sawTool = false;

  for await (const event of parseSse(raw)) {
    const data = event.data.trim();
    if (data.length === 0) continue;
    if (data === "[DONE]") {
      terminated = true;
      break;
    }
    if (event.event === "error") {
      throw streamErrorToHttpError({ provider: "opencode-go", rawBody: data });
    }
    let chunk: ChatChunk;
    try {
      chunk = JSON.parse(data) as ChatChunk;
    } catch {
      continue;
    }
    if (chunk.error) {
      throw streamErrorToHttpError({ provider: "opencode-go", rawBody: data });
    }
    if (!started) {
      started = true;
      yield chunk.id ? { kind: "message_start", id: chunk.id } : { kind: "message_start" };
    }
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta;
      if (delta) {
        const reasoning = reasoningText(delta);
        if (reasoning.length > 0) {
          yield { kind: "thinking_delta", text: reasoning };
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          yield { kind: "text_delta", text: delta.content };
        }
        if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
          yield { kind: "text_delta", text: delta.refusal };
        }
        for (const call of delta.tool_calls ?? []) {
          yield* applyToolDelta(call, tools);
          sawTool = true;
        }
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        stopReason = mapFinishReason(choice.finish_reason);
        terminated = true;
      }
    }
    const usage =
      usageFromOpenCodeGo(chunk.usage) ?? usageFromOpenCodeGo(chunk.choices?.[0]?.usage);
    if (usage) yield usage;
  }

  if (!terminated) {
    throw streamErrorToHttpError({
      provider: "opencode-go",
      rawBody: "Stream ended without a terminal marker.",
    });
  }

  if (stopReason === "stop" || stopReason === "tool_calls") {
    for (const buffer of tools.values()) {
      yield {
        kind: "tool_call_complete",
        id: buffer.id,
        name: buffer.name,
        input: toolArgumentsObject(buffer.args) ?? {},
      };
    }
  }
  if (sawTool && stopReason === "stop") stopReason = "tool_calls";
  yield { kind: "message_stop", stop_reason: stopReason };
}

/**
 * Computes exact non-cached `inputTokens`, `cacheReadInputTokens`, and cache
 * write counters from OpenCode Go SSE usage payloads.
 *
 * Prefers the structured `opencode.tokens` breakdown when present (which already
 * separates uncached `input`, `cache_read`, `cache_write_5m`, and `cache_write_1h`),
 * and falls back cleanly to standard OpenAI Chat Completions fields
 * (`prompt_tokens` minus `prompt_tokens_details.cached_tokens`).
 */
export function usageFromOpenCodeGo(value: unknown): ProviderEvent | null {
  if (!isRecord(value)) return null;
  const openCode = isRecord(value.opencode) ? value.opencode : null;
  const openCodeTokens = isRecord(openCode?.tokens) ? openCode.tokens : null;

  if (openCodeTokens) {
    const input = nonNegativeInt(openCodeTokens.input);
    const output =
      nonNegativeInt(openCodeTokens.output) ??
      nonNegativeInt(value.completion_tokens ?? value.output_tokens);
    const thought =
      nonNegativeInt(openCodeTokens.reasoning) ??
      nonNegativeInt(
        isRecord(value.completion_tokens_details)
          ? value.completion_tokens_details.reasoning_tokens
          : undefined,
      );
    const cacheRead = nonNegativeInt(openCodeTokens.cache_read);
    const write5m = nonNegativeInt(openCodeTokens.cache_write_5m);
    const write1h = nonNegativeInt(openCodeTokens.cache_write_1h);
    const writeTotal =
      write5m !== undefined || write1h !== undefined ? (write5m ?? 0) + (write1h ?? 0) : undefined;
    const cacheCreation = writeTotal !== undefined && writeTotal > 0 ? writeTotal : undefined;

    const event = usageEvent(input, output, thought, cacheCreation, cacheRead);
    if (!event) return null;
    if (write5m !== undefined && write5m > 0) event.cacheCreation5mInputTokens = write5m;
    if (write1h !== undefined && write1h > 0) event.cacheCreation1hInputTokens = write1h;
    return event;
  }

  const promptTotal = nonNegativeInt(value.prompt_tokens ?? value.input_tokens);
  const completionTotal = nonNegativeInt(value.completion_tokens ?? value.output_tokens);
  const inputDetails = isRecord(value.prompt_tokens_details)
    ? value.prompt_tokens_details
    : isRecord(value.input_tokens_details)
      ? value.input_tokens_details
      : null;
  const outputDetails = isRecord(value.completion_tokens_details)
    ? value.completion_tokens_details
    : isRecord(value.output_tokens_details)
      ? value.output_tokens_details
      : null;

  const cached =
    nonNegativeInt(inputDetails?.cached_tokens) ??
    nonNegativeInt(value.cached_input_tokens) ??
    nonNegativeInt(value.cache_read_input_tokens);
  const cacheWrite =
    nonNegativeInt(inputDetails?.cache_write_tokens) ??
    nonNegativeInt(value.cache_write_tokens) ??
    nonNegativeInt(value.cache_creation_input_tokens);

  const cachedAndWritten =
    cached === undefined && cacheWrite === undefined
      ? undefined
      : (cached ?? 0) + (cacheWrite ?? 0);
  const freshInput =
    promptTotal === undefined
      ? undefined
      : cachedAndWritten === undefined
        ? promptTotal
        : Math.max(0, promptTotal - cachedAndWritten);
  const cacheRead = promptTotal !== undefined ? (cached ?? 0) : cached;
  const thoughtTokens = nonNegativeInt(outputDetails?.reasoning_tokens);

  return usageEvent(freshInput, completionTotal, thoughtTokens, cacheWrite, cacheRead);
}

function nonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function* applyToolDelta(
  call: NonNullable<ChatDelta["tool_calls"]>[number],
  tools: Map<number, ToolBuffer>,
): Iterable<ProviderEvent> {
  const index = call.index ?? 0;
  const existing = tools.get(index);
  if (!existing) {
    const id = call.id ?? `${call.function?.name ?? "tool"}_${Date.now()}_${index}`;
    const name = call.function?.name ?? "";
    const buffer: ToolBuffer = { id, name, args: "" };
    tools.set(index, buffer);
    yield { kind: "tool_call_start", id, name };
  }
  const buffer = tools.get(index);
  if (buffer === undefined) return;
  if (call.id && call.id !== buffer.id) buffer.id = call.id;
  if (call.function?.name && buffer.name.length === 0) {
    buffer.name = call.function.name;
  }
  const args = call.function?.arguments;
  if (typeof args === "string" && args.length > 0) {
    buffer.args += args;
    yield { kind: "tool_call_input_delta", id: buffer.id, partial: args };
  }
}

function reasoningText(delta: ChatDelta): string {
  for (const value of [delta.reasoning_content, delta.reasoning, delta.reasoning_text]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  if (!Array.isArray(delta.reasoning_details)) return "";
  return delta.reasoning_details
    .map((detail) => {
      if (!isRecord(detail)) return "";
      return typeof detail.text === "string" ? detail.text : "";
    })
    .join("");
}

function mapFinishReason(reason: string): string {
  switch (reason) {
    case "stop":
    case "end":
      return "stop";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    default:
      throw streamErrorToHttpError({
        provider: "opencode-go",
        rawBody: `Stream returned an unsuccessful or unsupported finish reason: ${JSON.stringify(reason)}.`,
      });
  }
}
