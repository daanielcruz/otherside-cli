import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import type { ProviderRequest } from "@/engine/contract/types.ts";
import {
  defaultEffortForModel,
  effortLevelsForModel,
  parseModelId,
} from "@/engine/model/catalog.ts";
import { midSystemPromotionFor } from "@/engine/model/facts/mid-system-promotion.ts";
import {
  modelHasContextManagement as anthropicModelSupportsContextManagement,
  isEffortlessHaiku,
} from "@/engine/model/facts/model-family.ts";
import { sameAccountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import { isRetryableNetworkError } from "@/engine/providers/_shared/provider-error.ts";
import { isReasoningReplayRejected } from "@/engine/providers/_shared/reasoning-replay-state.ts";
import { streamErrorToHttpError } from "@/engine/providers/_shared/retry.ts";
import { toolArgumentsObject } from "@/engine/providers/_shared/streaming-json-repair.ts";
import { thinkingProvenance } from "@/engine/providers/_shared/thinking-provenance.ts";
import {
  ensureNonEmptyErrorContent,
  sanitizeToolResultContent,
} from "@/engine/providers/_shared/tool-result.ts";
import { usageFromAnthropic } from "@/engine/providers/_shared/usage.ts";
import {
  anthropicWireModelId,
  requestQualifiesForExtendedCacheTtl,
} from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { canPrecedeMidConversationSystem } from "@/engine/providers/anthropic/compose.ts";
import {
  anthropicEnvelopeDefaults,
  maxOutputTokensForModel as anthropicMaxOutputTokensForModel,
  applyAnthropicThinkingDisplay,
} from "@/engine/providers/anthropic/envelope.ts";
import { anthropicUserIdMetadata } from "@/engine/providers/anthropic/metadata.ts";
import { liftAvailabilityNotices } from "@/engine/providers/anthropic/notice-placement.ts";
import {
  AnthropicConnectionError,
  AnthropicStreamHttpError,
} from "@/engine/providers/anthropic/request-recovery.ts";
import { anthropicSignInForQuestion } from "@/engine/providers/anthropic/request-sign-in.ts";
import { StreamSilenceError } from "@/kernel/std/stream/idle-timeout.ts";
import { parseSse } from "@/kernel/std/stream/sse.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import {
  type ContentBlock,
  type Message,
  PDF_UNAVAILABLE_PLACEHOLDER,
} from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

interface AnthropicBlock {
  type: string;
  [k: string]: unknown;
}

interface AnthropicMessage {
  role: "user" | "assistant" | "system";
  content: AnthropicBlock[];
}

function isAnthropicShapeThinkingSignature(sig: string | undefined): sig is string {
  if (typeof sig !== "string") return false;
  if (sig.length < 400) return false;
  return /^[A-Za-z0-9+/=]+$/.test(sig);
}

interface BlockTranslateOpts {
  producedBy: ProviderId | undefined;
  producedModel: string | undefined;
  producedAccount: string | undefined;
  currentModel: string;
  currentAccount: string | undefined;
  target: ProviderId;
  suppressThinkingReplay: boolean;
}

function thinkingBlockToAnthropic(
  block: Extract<ContentBlock, { type: "thinking" }>,
  opts: BlockTranslateOpts,
): AnthropicBlock | null {
  // The API already rejected a replayed thinking block this session; every
  // rebuilt request drops thinking replay so the turn can proceed.
  if (opts.suppressThinkingReplay) return null;
  const produced = thinkingProvenance(block, opts);
  if (opts.target === "deepseek") {
    // Same rule as the anthropic branch below: a signed block replays only to
    // the provider + credential that produced it, and a missing signature is
    // never substituted with a fabricated empty one.
    if (produced.producedBy !== "deepseek") return null;
    if (!sameAccountFingerprint(produced.producedAccount, opts.currentAccount)) return null;
    if (typeof block.signature !== "string" || block.signature.length === 0) return null;
    return {
      type: "thinking",
      thinking: block.text,
      signature: block.signature,
    };
  }
  if (produced.producedBy !== opts.target) return null;
  // Signatures are bound to the credential that generated them, not the
  // model: replaying a block signed by another account is rejected with a
  // "thinking blocks cannot be modified" 400. Unstamped (legacy) blocks are
  // dropped because same-account provenance cannot be proven.
  if (!sameAccountFingerprint(produced.producedAccount, opts.currentAccount)) return null;
  if (!isAnthropicShapeThinkingSignature(block.signature)) return null;
  return { type: "thinking", thinking: block.text, signature: block.signature };
}

function anthropicToolResultContent(
  content: Extract<ContentBlock, { type: "tool_result" }>["content"],
  target: ProviderId,
): ReturnType<typeof sanitizeToolResultContent> {
  if (!Array.isArray(content)) return sanitizeToolResultContent(content);
  return content.map((part) => {
    if (part.type !== "pdf") {
      if (part.type === "image") {
        return {
          type: "image",
          source: {
            type: part.source.type,
            media_type: part.source.media_type,
            data: part.source.data,
          },
        };
      }
      return part;
    }
    if (!isClaudeMessagesRoute(target)) {
      return { type: "text", text: PDF_UNAVAILABLE_PLACEHOLDER };
    }
    return {
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: part.source.data,
      },
    };
  });
}

function blockToAnthropic(block: ContentBlock, opts: BlockTranslateOpts): AnthropicBlock | null {
  switch (block.type) {
    case "text":
      return {
        type: "text",
        text: block.text,
        ...(block.cache_control ? { cache_control: block.cache_control } : {}),
      };
    case "tool_use":
      return {
        type: "tool_use",
        id: block.id,
        name: block.name,
        // The wire accepts only an object; malformed arguments the model streamed
        // replay as an empty one so the conversation stays sendable.
        input: isRecord(block.input) ? block.input : {},
        caller: { type: "direct" },
      };
    case "tool_result": {
      const resultContent = anthropicToolResultContent(block.content, opts.target);
      return {
        tool_use_id: block.tool_use_id,
        type: "tool_result",
        content: block.is_error ? ensureNonEmptyErrorContent(resultContent) : resultContent,
        ...(typeof block.is_error === "boolean" ? { is_error: block.is_error } : {}),
        ...(block.cache_control ? { cache_control: block.cache_control } : {}),
      };
    }
    case "thinking":
      return thinkingBlockToAnthropic(block, opts);
    case "image":
      return {
        type: "image",
        source: {
          type: block.source.type,
          media_type: block.source.media_type,
          data: block.source.data,
        },
      };
    default:
      return null;
  }
}

export function buildAnthropicMessages(
  messages: Message[],
  ctx: RequestContext,
): {
  system: AnthropicBlock[] | undefined;
  out: AnthropicMessage[];
} {
  const target = ctx.provider;
  // Derived fresh at request build (not threaded through ctx) so a credential
  // switch — even one made mid-turn by another client — gates the very next
  // request, and rerouted ctx clones can never carry a stale fingerprint.
  const currentAccount = producedAccount(ctx, target);
  const suppressThinkingReplay = isReasoningReplayRejected(ctx.sessionId, target);
  const systemBlocks: AnthropicBlock[] = [];
  const out: AnthropicMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      const textBlocks: AnthropicBlock[] = [];
      for (const b of msg.content) {
        if (b.type !== "text") continue;
        textBlocks.push({
          type: "text",
          text: b.text,
          ...(b.cache_control ? { cache_control: b.cache_control } : {}),
        });
      }
      if (out.length === 0) systemBlocks.push(...textBlocks);
      else if (textBlocks.length > 0) out.push({ role: "system", content: textBlocks });
      continue;
    }
    const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
    const opts: BlockTranslateOpts = {
      producedBy: msg.producedBy,
      producedModel: msg.producedModel,
      producedAccount: msg.producedAccount,
      currentModel: ctx.model,
      currentAccount,
      target,
      suppressThinkingReplay,
    };
    const blocks = msg.content
      .map((block) => blockToAnthropic(block, opts))
      .filter((b): b is AnthropicBlock => b !== null);
    if (blocks.length === 0) continue;
    out.push({ role, content: blocks });
  }
  return { system: systemBlocks.length > 0 ? systemBlocks : undefined, out };
}

function stripCacheControlFromBlocks(blocks: AnthropicBlock[]): AnthropicBlock[] {
  return blocks.map(({ cache_control: _, ...rest }) => rest as AnthropicBlock);
}

// Requests without the extended-cache-ttl beta must not carry ttl in the body;
// other cache_control fields (type, scope) stay untouched.
function dropExtendedCacheTtlFromBlocks(blocks: AnthropicBlock[]): AnthropicBlock[] {
  return blocks.map((block) => {
    const cc = block.cache_control;
    if (!cc || typeof cc !== "object" || !("ttl" in cc)) return block;
    const { ttl: _, ...rest } = cc as Record<string, unknown>;
    return { ...block, cache_control: rest };
  });
}

function frameSystemReminder(block: AnthropicBlock): AnthropicBlock {
  if (block.type !== "text" || typeof block.text !== "string") return block;
  const trimmed = block.text.trim();
  if (trimmed.startsWith("<system-reminder>") && trimmed.endsWith("</system-reminder>")) {
    return block;
  }
  return { ...block, text: `<system-reminder>\n${block.text}\n</system-reminder>` };
}

/** Keeps textual system turns at accepted wire positions without moving their instructions. */
export function normalizeAnthropicSystemMessages(messages: AnthropicMessage[]): AnthropicMessage[] {
  const coalesced: AnthropicMessage[] = [];
  for (const message of messages) {
    const previous = coalesced.at(-1);
    if (message.role === "system" && previous?.role === "system") {
      coalesced[coalesced.length - 1] = {
        ...previous,
        content: [...previous.content, ...message.content],
      };
    } else {
      coalesced.push(message);
    }
  }

  let changed = coalesced.length !== messages.length;
  const positioned = coalesced.map((message, index): AnthropicMessage => {
    if (message.role !== "system") return message;
    const next = coalesced[index + 1];
    if (
      canPrecedeMidConversationSystem(coalesced[index - 1]) &&
      (next === undefined || next.role === "assistant")
    ) {
      return message;
    }
    changed = true;
    return { ...message, role: "user", content: message.content.map(frameSystemReminder) };
  });
  const hasAdjacentUsers = positioned.some(
    (message, index) =>
      index > 0 && message.role === "user" && positioned[index - 1]?.role === "user",
  );
  if (!changed && !hasAdjacentUsers) return messages;

  const out: AnthropicMessage[] = [];
  for (const message of positioned) {
    const previous = out.at(-1);
    if (message.role === "user" && previous?.role === "user") {
      const content = [...previous.content, ...message.content];
      out[out.length - 1] = {
        ...previous,
        content: [
          ...content.filter((block) => block.type === "tool_result"),
          ...content.filter((block) => block.type !== "tool_result"),
        ],
      };
    } else {
      out.push(message);
    }
  }
  return out;
}

function toWireSystemMessage(
  msg: AnthropicMessage,
): AnthropicMessage | { role: AnthropicMessage["role"]; content: string } {
  if (msg.role !== "system") return msg;
  // The trailing cache breakpoint keeps its block shape; only a breakpoint-free
  // system message of one block flattens to string content. Several blocks
  // stay blocks, so a block added later never rewrites the ones before it.
  if (msg.content.some((block) => block.cache_control !== undefined)) return msg;
  if (msg.content.length > 1) return msg;
  const text = msg.content
    .map((block) => (typeof block.text === "string" ? block.text : ""))
    .join("\n");
  return { role: msg.role, content: text };
}

// A side question reuses the parent conversation as a shared cache prefix and
// never writes a cache entry for its own suffix: the question message carries
// no breakpoint, and a plain ephemeral anchor sits on the message right before
// it (the end of the shared prefix).
function anchorCacheOnSharedPrefix(messages: AnthropicMessage[]): AnthropicMessage[] {
  const out = messages.map((msg) => ({
    ...msg,
    content: msg.content.map((block) => {
      if (block.cache_control === undefined) return block;
      const { cache_control: _dropped, ...rest } = block;
      return rest;
    }),
  }));
  const anchor = out[out.length - 2];
  const block = anchor?.content[anchor.content.length - 1];
  if (anchor && block) {
    anchor.content[anchor.content.length - 1] = {
      ...block,
      cache_control: { type: "ephemeral" },
    };
  }
  return out;
}

export interface AnthropicRequestOptions {
  /** Whether real tool declarations stream their input eagerly; only api.anthropic.com accepts it. */
  eagerInputStreaming?: boolean;
}

export function translateRequestAnthropic(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
  { eagerInputStreaming = ctx.provider === "anthropic" }: AnthropicRequestOptions = {},
): unknown {
  const parsed = parseModelId(ctx.model);
  const { system, out } = buildAnthropicMessages(
    liftAvailabilityNotices(messages, midSystemPromotionFor(ctx)),
    ctx,
  );
  const envelope = anthropicEnvelopeDefaults();
  const isTitle = ctx.cacheRole === "title";
  const extendedCacheTtl = requestQualifiesForExtendedCacheTtl(ctx);

  const scrubCacheControl = (blocks: AnthropicBlock[]): AnthropicBlock[] => {
    if (isTitle) return stripCacheControlFromBlocks(blocks);
    if (!extendedCacheTtl) return dropExtendedCacheTtlFromBlocks(blocks);
    return blocks;
  };
  const wireSystem = system ? scrubCacheControl(system) : system;
  let conversation = normalizeAnthropicSystemMessages(out).map((msg) => ({
    ...msg,
    content: scrubCacheControl(msg.content),
  }));
  if (ctx.cacheRole === "side-question") conversation = anchorCacheOnSharedPrefix(conversation);
  const wireOut = conversation.map(toWireSystemMessage);

  const body: Record<string, unknown> = {
    model: anthropicWireModelId(parsed.base, ctx.agentic !== false && !ctx.parentThreadId),
    messages: wireOut,
  };
  if (wireSystem && wireSystem.length > 0) body.system = wireSystem;
  if (tools && tools.length > 0) {
    body.tools = eagerInputStreaming ? withEagerInputStreaming(tools) : tools;
  }
  // A sign-in that can no longer be used names no install: its request stops before it is sent.
  const signIn = anthropicSignInForQuestion(ctx);
  if (signIn !== null) body.metadata = { user_id: anthropicUserIdMetadata(ctx.sessionId, signIn) };

  Object.assign(body, envelope);
  applyAnthropicModelEnvelope(body, ctx);
  if (ctx.showThinkingSummaries === false || ctx.suppressThinkingSummary === true) {
    applyAnthropicThinkingDisplay(body, "omitted");
  }
  return body;
}

/**
 * Fits the shared envelope to the request's model: its output ceiling, an effort it
 * accepts, and context management only where the model has it. Every request built on
 * the shared envelope needs this, or a model without the default effort refuses it.
 */
export function applyAnthropicModelEnvelope(
  body: Record<string, unknown>,
  ctx: Pick<RequestContext, "model" | "provider" | "effort" | "disableThinking">,
): void {
  const base = parseModelId(ctx.model).base;
  body.max_tokens = anthropicMaxOutputTokensForModel(base);
  applyAnthropicEffortEnvelope(body, base, ctx.provider, ctx.effort, ctx.disableThinking === true);
  if (!anthropicModelSupportsContextManagement(base)) delete body.context_management;
}

const DEFERRED_PLACEHOLDER_NAME = "DeferredToolPlaceholder";

// Every real tool declaration streams its input eagerly; the deferred
// placeholder is the single carve-out.
function withEagerInputStreaming(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (typeof tool !== "object" || tool === null || Array.isArray(tool)) return tool;
    const record = tool as Record<string, unknown>;
    if (record.name === DEFERRED_PLACEHOLDER_NAME) return tool;
    return { ...record, eager_input_streaming: true };
  });
}

function applyAnthropicEffortEnvelope(
  body: Record<string, unknown>,
  model: string,
  provider: ProviderId,
  effort: EffortLevel | null,
  disableThinking: boolean,
): void {
  // The catalog's effort fallback answers for models it does not list; the
  // family fact outranks it: haiku before 5.5 accepts neither adaptive
  // thinking nor effort control, so its only valid envelope is neither.
  const levels = isEffortlessHaiku(model) ? [] : effortLevelsForModel({ provider, model });
  const selected = disableThinking ? null : (effort ?? defaultEffortForModel({ provider, model }));
  if (selected === null || levels.length === 0 || !levels.some((level) => level === selected)) {
    delete body.thinking;
    delete body.context_management;
    stripAnthropicOutputEffort(body);
    return;
  }
  const output = body.output_config;
  if (output && typeof output === "object" && !Array.isArray(output)) {
    (output as Record<string, unknown>).effort = selected;
  }
}

function stripAnthropicOutputEffort(body: Record<string, unknown>): void {
  const output = body.output_config;
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    delete record.effort;
    // An output_config with nothing left in it is not a wire shape to send.
    if (Object.keys(record).length === 0) delete body.output_config;
  }
}

interface AnthropicToolBlockState {
  id: string;
  name: string;
  buffer: string;
}

interface AnthropicResponseState {
  openBlocks: Map<number, { type: string; hasContent: boolean }>;
  completedAnswer: boolean;
  completedTool: boolean;
  stopped: boolean;
  stopReason?: string;
}

function responseError(text: string, request?: ProviderRequest, truncated = false): ProviderEvent {
  return {
    kind: "error",
    error: text,
    meta: {
      source: "transport",
      errorClass: "api-retryable-exhausted",
      modal: false,
      retryable: false,
      title: "API error",
      summary: text,
      rawDetail: text,
      displayText: text,
      ...(truncated ? { truncatedAfterOutput: true } : {}),
      actions: [],
      providerContext: {
        provider: request?.ctx.provider ?? "anthropic",
        model: request?.ctx.model,
        failure: "transient",
      },
    },
  };
}

async function* translateAnthropicJson(
  raw: AsyncIterable<Uint8Array>,
  request: ProviderRequest,
): AsyncIterable<ProviderEvent> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of raw) text += decoder.decode(chunk, { stream: true });
  text += decoder.decode();
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    yield responseError("API Error: The response body was malformed. Try again.", request);
    return;
  }
  if (
    !isRecord(message) ||
    message.type !== "message" ||
    !Array.isArray(message.content) ||
    typeof message.stop_reason !== "string"
  ) {
    yield responseError("API Error: The response body was malformed. Try again.", request);
    return;
  }
  yield { kind: "message_start", ...(typeof message.id === "string" ? { id: message.id } : {}) };
  const usage = usageFromAnthropic(message.usage);
  if (usage) yield usage;
  for (const block of message.content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string")
      yield { kind: "text_delta", text: block.text };
    if (block.type === "thinking") {
      if (typeof block.thinking === "string")
        yield { kind: "thinking_delta", text: block.thinking };
      if (typeof block.signature === "string")
        yield { kind: "thinking_signature", signature: block.signature };
    }
    if (
      block.type === "tool_use" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      yield { kind: "tool_call_start", id: block.id, name: block.name };
      yield {
        kind: "tool_call_complete",
        id: block.id,
        name: block.name,
        input: isRecord(block.input) ? block.input : {},
      };
    }
  }
  yield { kind: "message_stop", stop_reason: mapAnthropicStopReason(message.stop_reason) };
}

export async function* translateResponseAnthropic(
  raw: AsyncIterable<Uint8Array>,
  request?: ProviderRequest,
): AsyncIterable<ProviderEvent> {
  if (
    request?.ctx.provider === "anthropic" &&
    isRecord(request.body) &&
    request.body.stream === false
  ) {
    yield* translateAnthropicJson(raw, request);
    return;
  }
  const state: AnthropicResponseState = {
    openBlocks: new Map(),
    completedAnswer: false,
    completedTool: false,
    stopped: false,
  };
  if (request && !isClaudeMessagesRoute(request.ctx.provider)) {
    yield* translateAnthropicSse(raw, state);
    return;
  }
  if (request)
    request.finalizeResponseError = (error) => finalizeAnthropicResponse(state, error, request);
  let failure: unknown;
  try {
    yield* translateAnthropicSse(raw, state);
    if (state.stopped) return;
    failure = Object.assign(new Error("Part of the response never arrived"), {
      code: "ConnectionClosed",
    });
  } catch (error) {
    if (request?.ctx.abortSignal?.aborted) throw error;
    failure = error;
  }
  yield* finalizeAnthropicResponse(state, failure, request);
}

async function* finalizeAnthropicResponse(
  state: AnthropicResponseState,
  failure: unknown,
  request?: ProviderRequest,
): AsyncIterable<ProviderEvent> {
  if (request?.ctx.abortSignal?.aborted) throw failure;
  if (state.stopReason !== undefined && state.openBlocks.size === 0) {
    yield { kind: "message_stop", stop_reason: state.stopReason };
    return;
  }
  if (state.completedAnswer || state.completedTool) {
    const detail =
      failure instanceof StreamSilenceError
        ? "The response stopped arriving"
        : failure instanceof AnthropicStreamHttpError
          ? "Server error mid-response"
          : failure instanceof SyntaxError
            ? "The response stream was malformed"
            : failure instanceof Error && failure.message === "Part of the response never arrived"
              ? failure.message
              : "Connection lost mid-response";
    yield { kind: "message_stop", stop_reason: state.completedTool ? "tool_calls" : "stop" };
    yield responseError(
      `API Error: ${detail}. The response above may be incomplete.`,
      request,
      !state.completedTool,
    );
    return;
  }
  if (failure instanceof ProviderHttpError || failure instanceof StreamSilenceError) throw failure;
  if (isRetryableNetworkError(failure)) throw new AnthropicConnectionError(failure);
  throw failure;
}

async function* translateAnthropicSse(
  raw: AsyncIterable<Uint8Array>,
  state: AnthropicResponseState,
): AsyncIterable<ProviderEvent> {
  const tools = new Map<number, AnthropicToolBlockState>();
  let stopReason = "stop";
  let refusal: string | undefined;
  let messageStarted = false;

  for await (const ev of parseSse(raw)) {
    if (!ev.data) continue;
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const eventName = ev.event || (typeof data.type === "string" ? data.type : "");

    switch (eventName) {
      case "message_start": {
        const startMessage = data.message as Record<string, unknown> | undefined;
        if (!messageStarted) {
          messageStarted = true;
          const startId = typeof startMessage?.id === "string" ? startMessage.id : undefined;
          yield startId !== undefined
            ? { kind: "message_start", id: startId }
            : { kind: "message_start" };
        }
        const startUsage = usageFromAnthropic(startMessage?.usage);
        if (startUsage) yield startUsage;
        break;
      }
      case "content_block_start": {
        const block = data.content_block as Record<string, unknown> | undefined;
        const idx = typeof data.index === "number" ? data.index : -1;
        if (block)
          state.openBlocks.set(idx, {
            type: String(block.type),
            hasContent: typeof block.text === "string" && block.text.length > 0,
          });
        if (block && block.type === "tool_use") {
          const id = String(block.id ?? "");
          const name = String(block.name ?? "");
          tools.set(idx, { id, name, buffer: "" });
          yield { kind: "tool_call_start", id, name };
        }
        break;
      }
      case "content_block_delta": {
        const delta = data.delta as Record<string, unknown> | undefined;
        if (!delta) break;
        const idx = typeof data.index === "number" ? data.index : -1;
        const dt = String(delta.type ?? "");
        if (dt === "text_delta") {
          const text = String(delta.text ?? "");
          if (text) {
            const block = state.openBlocks.get(idx);
            if (block) block.hasContent = true;
            yield { kind: "text_delta", text };
          }
        } else if (dt === "thinking_delta") {
          const text = String(delta.thinking ?? "");
          if (text) yield { kind: "thinking_delta", text };
        } else if (dt === "signature_delta") {
          const signature = String(delta.signature ?? "");
          if (signature) yield { kind: "thinking_signature", signature };
        } else if (dt === "input_json_delta") {
          const partial = String(delta.partial_json ?? "");
          const tool = tools.get(idx);
          if (tool && partial) {
            tool.buffer += partial;
            yield { kind: "tool_call_input_delta", id: tool.id, partial };
          }
        }
        break;
      }
      case "content_block_stop": {
        const idx = typeof data.index === "number" ? data.index : -1;
        const block = state.openBlocks.get(idx);
        if (block?.type === "text" && block.hasContent) state.completedAnswer = true;
        state.openBlocks.delete(idx);
        const tool = tools.get(idx);
        if (tool) {
          state.completedTool = true;
          tools.delete(idx);
          yield {
            kind: "tool_call_complete",
            id: tool.id,
            name: tool.name,
            input: toolArgumentsObject(tool.buffer) ?? {},
          };
        }
        break;
      }
      case "message_delta": {
        const delta = data.delta as Record<string, unknown> | undefined;
        if (delta && typeof delta.stop_reason === "string") {
          stopReason = mapAnthropicStopReason(delta.stop_reason);
          state.stopReason = stopReason;
        }
        const details = delta?.stop_details as Record<string, unknown> | undefined;
        if (details?.type === "refusal" && typeof details.explanation === "string") {
          refusal = details.explanation;
        }
        const usage = usageFromAnthropic(data.usage);
        if (usage) yield usage;
        break;
      }
      case "message_stop": {
        state.stopped = true;
        yield refusal !== undefined
          ? { kind: "message_stop", stop_reason: stopReason, refusal }
          : { kind: "message_stop", stop_reason: stopReason };
        return;
      }
      case "error": {
        const error = streamErrorToHttpError({
          provider: "/v1/messages",
          rawBody: ev.data,
        });
        throw new AnthropicStreamHttpError(error);
      }
      default:
        break;
    }
  }
}

function mapAnthropicStopReason(r: string): string {
  switch (r) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    // A reply cut at the context window is cut mid-output like one cut at
    // max_tokens, so both take the same resume-from-where-it-stopped recovery.
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "refusal";
    // pause_turn and compaction end the turn: only tool calls continue it.
    default:
      return "stop";
  }
}
