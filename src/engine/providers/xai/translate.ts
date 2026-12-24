import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import { sameAccountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { isReasoningReplayRejected } from "@/engine/providers/_shared/reasoning-replay-state.ts";
import {
  readResponseEvents,
  responseTextDelta,
} from "@/engine/providers/_shared/response-events.ts";
import { streamErrorToHttpError } from "@/engine/providers/_shared/retry.ts";
import { toolArgumentsObject } from "@/engine/providers/_shared/streaming-json-repair.ts";
import { thinkingProvenance } from "@/engine/providers/_shared/thinking-provenance.ts";
import { usageFromOpenAi } from "@/engine/providers/_shared/usage.ts";
import {
  highestReasoningEffort,
  lowestReasoningEffort,
  modelListsEffort,
  modelSupportsReasoning,
} from "@/engine/providers/xai/models.ts";
import { hostedSearchTools, isHostedSearchName } from "@/engine/providers/xai/search/request.ts";
import { HostedSearchStream, hostedSearchReplay } from "@/engine/providers/xai/search/stream.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import { toolResultText } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

// xAI's CLI chat proxy speaks the OpenAI Responses protocol. Input items are
// `{type:"message", role, content}` (content is a plain string for text, an
// array of input_text/input_image parts when a user turn carries images), plus
// function_call / function_call_output / reasoning items. store:false is paired
// with include:["reasoning.encrypted_content"], so encrypted reasoning must be
// echoed back across turns (bound to the credential + model that produced it).

interface GrokInputItem {
  type?: string;
  role?: string;
  [k: string]: unknown;
}

interface GrokFunctionTool {
  type: "function";
  name: string;
  description?: string;
  parameters: unknown;
}

interface GrokHostedTool {
  type: string;
}

type GrokTool = GrokFunctionTool | GrokHostedTool;

const EMPTY_SCHEMA = { type: "object", properties: {} };
const REASONING_SUMMARY = "concise";

// Hosted searches execute inside the provider turn, not through local dispatch.
function toolsToGrok(tools: unknown[], ctx: RequestContext): GrokTool[] {
  const out: GrokTool[] = [];
  let hasDeclarations = false;
  for (const decl of tools) {
    if (!isRecord(decl) || typeof decl.name !== "string" || decl.name.length === 0) continue;
    hasDeclarations = true;
    if (isHostedSearchName(decl.name)) continue;
    const def: GrokFunctionTool = {
      type: "function",
      name: decl.name,
      parameters: decl.input_schema ?? EMPTY_SCHEMA,
    };
    if (typeof decl.description === "string") def.description = decl.description;
    out.push(def);
  }
  // Auxiliary requests without tools do not enable hosted search.
  if (hasDeclarations) out.push(...hostedSearchTools(ctx));
  return out;
}

function collectHostedSearchCallIds(messages: Message[]): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const b of m.content) {
      if (b.type === "tool_use" && isHostedSearchName(b.name)) ids.add(b.id);
    }
  }
  return ids;
}

function blockToText(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function toolResultToGrok(
  r: Extract<ContentBlock, { type: "tool_result" }>,
  hostedIds: ReadonlySet<string>,
): GrokInputItem {
  if (hostedIds.has(r.tool_use_id)) {
    return {
      type: "message",
      role: "assistant",
      content: `Search results:\n${toolResultText(r.content)}`,
    };
  }
  return {
    type: "function_call_output",
    call_id: r.tool_use_id,
    output: toolResultText(r.content),
  };
}

function userMessageItem(blocks: ContentBlock[]): GrokInputItem | null {
  const hasImage = blocks.some((b) => b.type === "image");
  if (!hasImage) {
    const text = blockToText(blocks);
    return text.length > 0 ? { type: "message", role: "user", content: text } : null;
  }
  const parts: GrokInputItem[] = [];
  for (const b of blocks) {
    if (b.type === "text" && b.text.length > 0) {
      parts.push({ type: "input_text", text: b.text });
    } else if (b.type === "image") {
      parts.push({
        type: "input_image",
        image_url: `data:${b.source.media_type};base64,${b.source.data}`,
        detail: "auto",
      });
    }
  }
  return parts.length > 0 ? { type: "message", role: "user", content: parts } : null;
}

function messagesToGrokInput(
  messages: Message[],
  currentModel: string,
  currentAccount: string | undefined,
  suppressEncryptedReasoning: boolean,
): GrokInputItem[] {
  const out: GrokInputItem[] = [];
  // Hosted calls replay as provider items, never as client function calls.
  const hostedIds = collectHostedSearchCallIds(messages);
  for (const m of messages) {
    if (m.role === "system") {
      const text = blockToText(m.content);
      if (text.length > 0) out.push({ type: "message", role: "system", content: text });
      continue;
    }
    if (m.role === "user") {
      const toolResults = m.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result",
      );
      for (const r of toolResults) {
        out.push(toolResultToGrok(r, hostedIds));
      }
      const userItem = userMessageItem(m.content);
      if (userItem) out.push(userItem);
      continue;
    }
    if (m.role === "assistant") {
      // Encrypted reasoning is bound to the provider, credential, and model
      // that produced it; replaying a blob from another provider, account, or
      // model is rejected by the proxy. Provenance is judged per block — a
      // rebuilt message can carry blocks from several producers — and
      // unstamped (legacy) blocks drop because same-provider provenance
      // cannot be proven.
      const reasoning = m.content.find((b): b is Extract<ContentBlock, { type: "thinking" }> => {
        if (b.type !== "thinking") return false;
        if (typeof b.signature !== "string" || b.signature.length === 0) return false;
        const produced = thinkingProvenance(b, m);
        return (
          produced.producedBy === "xai" &&
          produced.producedModel === currentModel &&
          sameAccountFingerprint(produced.producedAccount, currentAccount)
        );
      });
      if (reasoning?.signature && !suppressEncryptedReasoning) {
        const summary =
          reasoning.text.length > 0 ? [{ type: "summary_text", text: reasoning.text }] : [];
        out.push({ type: "reasoning", summary, encrypted_content: reasoning.signature });
      }
      const text = blockToText(m.content);
      if (text.length > 0) out.push({ type: "message", role: "assistant", content: text });
      const toolUses = m.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use",
      );
      for (const tu of toolUses) {
        if (isHostedSearchName(tu.name)) {
          const replay = hostedSearchReplay(tu.input);
          if (replay) out.push(replay);
          continue;
        }
        out.push({
          type: "function_call",
          call_id: tu.id,
          name: tu.name,
          arguments: typeof tu.input === "string" ? tu.input : JSON.stringify(tu.input ?? {}),
          status: "completed",
        });
      }
      continue;
    }
    if (m.role === "tool") {
      const toolResults = m.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result",
      );
      for (const r of toolResults) {
        out.push(toolResultToGrok(r, hostedIds));
      }
    }
  }
  return out;
}

// Wire efforts are the ones the model lists (4.6: low|medium|high|xhigh;
// 4.5: low|medium|high). `max` is otherside-only and folds to the model's
// highest listed effort. An effort the model does not list also folds up/down
// to the nearest listed ceiling. disableThinking maps to synthetic "none",
// which the chat proxy rejects on the reasoning flagships — the caller then
// approximates off with the cheapest real effort.
function reasoningEffortFor(
  ctx: RequestContext,
): "none" | "low" | "medium" | "high" | "xhigh" | null {
  if (ctx.disableThinking) return "none";
  const asked = ctx.effort;
  if (!asked) return null;
  // `max` is never a wire effort — always fold to the model's highest listed.
  if (asked === "max") return highestReasoningEffort(ctx.model);
  if (asked !== "low" && asked !== "medium" && asked !== "high" && asked !== "xhigh") {
    return null;
  }
  if (modelListsEffort(ctx.model, asked)) return asked;
  // Asked for something the model lacks (e.g. xhigh on 4.5) → highest listed.
  return highestReasoningEffort(ctx.model);
}

export function translateRequestGrok(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  const grokTools = toolsToGrok(tools, ctx);

  // "Thinking off" (disableThinking, aux one-shots) maps to the synthetic "none"
  // — but the chat proxy 400s `reasoning_effort: "none"` on the reasoning
  // flagships, which have no true off switch. Approximate off with the model's
  // cheapest real effort and drop the summary/include/replay.
  const reasoningModel = modelSupportsReasoning(ctx.model);
  const requestedEffort = reasoningModel ? reasoningEffortFor(ctx) : null;
  const thinkingOff = requestedEffort === "none";
  const effort = thinkingOff ? lowestReasoningEffort(ctx.model) : requestedEffort;
  const fullThinking = reasoningModel && !thinkingOff;

  const body: Record<string, unknown> = {
    model: ctx.model,
    input: messagesToGrokInput(
      messages,
      ctx.model,
      producedAccount(ctx, ctx.provider),
      !fullThinking || isReasoningReplayRejected(ctx.sessionId, ctx.provider),
    ),
    store: false,
    stream: true,
  };

  if (reasoningModel) {
    if (fullThinking) {
      // Full reasoning rides alongside the concise summary the grok-cli requests
      // and round-trips the encrypted transcript across turns.
      const reasoning: Record<string, unknown> = { summary: REASONING_SUMMARY };
      if (effort) reasoning.effort = effort;
      body.reasoning = reasoning;
      body.include = ["reasoning.encrypted_content"];
    } else if (effort) {
      // Minimized thinking: just the cheapest effort, no summary/include.
      body.reasoning = { effort };
    }
  }

  if (grokTools.length > 0) {
    body.tools = grokTools;
    body.tool_choice = "auto";
    body.include = [
      ...(fullThinking ? ["reasoning.encrypted_content"] : []),
      "no_inline_citations",
    ];
  }
  return body;
}

interface GrokToolBuf {
  id: string;
  name: string;
  buffer: string;
}

function grokUsage(value: unknown): ProviderEvent | null {
  const usage = usageFromOpenAi(value);
  if (usage?.kind !== "usage" || !isRecord(value) || !isRecord(value.context_details)) return usage;
  // Hosted searches count multiple passes in usage, but only the final pass occupies context.
  const { input_tokens: input, output_tokens: output } = value.context_details;
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0) return usage;
  if (typeof output !== "number" || !Number.isSafeInteger(output) || output < 0) return usage;
  return { ...usage, contextTokens: input + output };
}

export async function* translateResponseGrok(
  raw: AsyncIterable<Uint8Array>,
): AsyncIterable<ProviderEvent> {
  const tools = new Map<string, GrokToolBuf>();
  const searches = new HostedSearchStream();
  let started = false;
  let sawTool = false;
  let sawTerminal = false;
  const summaryParts = new Map<string, number>();
  let lastReasoning: { itemId: string; source: string; part: number } | undefined;
  function* emitReasoning(input: {
    itemId: string;
    source: string;
    part: number;
    text: string;
  }): Generator<ProviderEvent> {
    if (
      lastReasoning &&
      (lastReasoning.itemId !== input.itemId ||
        lastReasoning.source !== input.source ||
        lastReasoning.part !== input.part)
    ) {
      yield { kind: "thinking_delta", text: "\n\n" };
    }
    lastReasoning = input;
    yield { kind: "thinking_delta", text: input.text };
  }
  const itemSawText = new Set<string>();
  const itemSawReasoning = new Set<string>();

  for await (const ev of readResponseEvents(raw)) {
    const data = ev.data;
    const eventName = ev.name;
    yield* searches.observe(eventName, data);
    if (
      ev.itemId !== undefined &&
      ev.phase !== undefined &&
      (eventName === "response.output_item.added" || eventName === "response.output_item.done")
    ) {
      yield { kind: "text_phase", itemId: ev.itemId, phase: ev.phase };
    }

    switch (eventName) {
      case "response.created":
      case "response.in_progress": {
        if (!started) {
          started = true;
          yield { kind: "message_start" };
        }
        break;
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta": {
        const text = typeof data.delta === "string" ? data.delta : "";
        if (text) {
          const itemId = String(data.item_id ?? "");
          if (itemId) itemSawReasoning.add(itemId);
          const source = eventName === "response.reasoning_text.delta" ? "text" : "summary";
          const part =
            typeof data.summary_index === "number"
              ? data.summary_index
              : (summaryParts.get(itemId) ?? 0);
          yield* emitReasoning({ itemId, source, part, text });
        }
        break;
      }
      case "response.reasoning_summary_part.added": {
        const itemId = String(data.item_id ?? "");
        summaryParts.set(
          itemId,
          typeof data.summary_index === "number"
            ? data.summary_index
            : (summaryParts.get(itemId) ?? -1) + 1,
        );
        break;
      }
      case "response.reasoning_summary_text.done":
      case "response.reasoning_summary_part.done":
      case "response.reasoning_text.done":
      case "response.function_call_arguments.done":
        break;
      case "response.output_item.added": {
        const item = (data.item ?? {}) as Record<string, unknown>;
        const itype = String(item.type ?? "");
        if (itype === "function_call") {
          const callId = String(item.call_id ?? "");
          const itemId = String(item.id ?? "") || callId;
          const name = String(item.name ?? "");
          tools.set(itemId, { id: callId, name, buffer: "" });
          sawTool = true;
          yield { kind: "tool_call_start", id: callId, name };
        }
        break;
      }
      case "response.function_call_arguments.delta": {
        const itemId = String(data.item_id ?? data.call_id ?? "");
        const partial = typeof data.delta === "string" ? data.delta : "";
        const t = tools.get(itemId);
        if (t && partial) {
          t.buffer += partial;
          yield { kind: "tool_call_input_delta", id: t.id, partial };
        }
        break;
      }
      case "response.output_text.delta": {
        const text = typeof data.delta === "string" ? data.delta : "";
        if (text) {
          const itemId = String(data.item_id ?? "");
          if (itemId) itemSawText.add(itemId);
          yield responseTextDelta(ev, text);
        }
        break;
      }
      case "response.output_item.done": {
        const item = (data.item ?? {}) as Record<string, unknown>;
        const itype = String(item.type ?? "");
        if (itype === "message") {
          const itemId = String(item.id ?? "");
          if (!itemSawText.has(itemId)) {
            const content = Array.isArray(item.content) ? item.content : [];
            for (const block of content) {
              if (typeof block !== "object" || block === null) continue;
              const b = block as Record<string, unknown>;
              if (b.type === "output_text" && typeof b.text === "string" && b.text.length > 0) {
                yield responseTextDelta(ev, b.text);
              }
            }
          }
          if (itemId) itemSawText.add(itemId);
          break;
        }
        if (itype === "function_call") {
          const itemId = String(item.id ?? "") || String(item.call_id ?? "");
          const t = tools.get(itemId);
          if (t) {
            tools.delete(itemId);
            const rawArgs = typeof item.arguments === "string" ? item.arguments : "";
            const input = toolArgumentsObject(t.buffer) ?? toolArgumentsObject(rawArgs) ?? {};
            yield { kind: "tool_call_complete", id: t.id, name: t.name, input };
          } else {
            const callId = String(item.call_id ?? "") || String(item.id ?? "");
            const name = String(item.name ?? "");
            const rawArgs = typeof item.arguments === "string" ? item.arguments : "";
            sawTool = true;
            yield { kind: "tool_call_start", id: callId, name };
            const input = toolArgumentsObject(rawArgs) ?? {};
            yield { kind: "tool_call_complete", id: callId, name, input };
          }
        } else if (itype === "reasoning") {
          const itemId = String(item.id ?? "");
          if (itemId && !itemSawReasoning.has(itemId)) {
            const summary = Array.isArray(item.summary) ? item.summary : [];
            for (let i = 0; i < summary.length; i++) {
              const block = summary[i];
              if (typeof block !== "object" || block === null) continue;
              const b = block as Record<string, unknown>;
              if (b.type === "summary_text" && typeof b.text === "string" && b.text.length > 0) {
                yield* emitReasoning({ itemId, source: "summary", part: i, text: b.text });
              }
            }
          }
          // store:false returns the reasoning under encrypted_content; carry it
          // as the thinking signature so the next turn can replay it.
          const enc = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
          if (enc.length > 0) yield { kind: "thinking_signature", signature: enc };
        }
        break;
      }
      case "response.completed":
      case "response.done": {
        const response = data.response as Record<string, unknown> | undefined;
        const usage = grokUsage(response?.usage);
        if (usage) yield usage;
        sawTerminal = true;
        yield { kind: "message_stop", stop_reason: sawTool ? "tool_calls" : "stop" };
        break;
      }
      case "response.incomplete": {
        const response = data.response as Record<string, unknown> | undefined;
        const usage = grokUsage(response?.usage);
        if (usage) yield usage;
        const reason = (response?.incomplete_details as Record<string, unknown> | undefined)
          ?.reason;
        sawTerminal = true;
        if (sawTool) {
          yield { kind: "message_stop", stop_reason: "tool_calls" };
        } else if (reason === "max_prompt_tokens") {
          throw streamErrorToHttpError({
            provider: "xai/responses",
            rawBody: JSON.stringify({
              error: { code: "context_length_exceeded", message: "max_prompt_tokens" },
            }),
            fallbackStatus: 400,
          });
        } else {
          yield {
            kind: "message_stop",
            stop_reason: reason === "content_filter" ? "refusal" : "length",
          };
        }
        break;
      }
      case "error":
      case "response.failed":
      case "response.error": {
        const errObj =
          ((data.response as Record<string, unknown> | undefined)?.error as
            | Record<string, unknown>
            | undefined) ?? (data.error as Record<string, unknown> | undefined);
        const rawBody = errObj ? JSON.stringify({ error: errObj }) : ev.rawData;
        throw streamErrorToHttpError({ provider: "xai/responses", rawBody });
      }
      case "response.cancelled": {
        sawTerminal = true;
        yield { kind: "message_stop", stop_reason: "cancelled" };
        break;
      }
      default:
        break;
    }
  }

  if (!sawTerminal) {
    throw streamErrorToHttpError({
      provider: "xai/responses",
      rawBody: JSON.stringify({
        error: { type: "api_error", message: "stream closed before response.completed" },
      }),
      fallbackStatus: 500,
    });
  }
}
