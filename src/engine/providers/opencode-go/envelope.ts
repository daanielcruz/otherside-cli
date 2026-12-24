import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import { isVisionCapable, stripNonVisionImages } from "@/engine/model/facts/capabilities.ts";
import { sameAccountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { remainingContextTokens } from "@/engine/providers/_shared/context-room.ts";
import { isReasoningReplayRejected } from "@/engine/providers/_shared/reasoning-replay-state.ts";
import { KEPT_THINKING_HEADROOM_TOKENS } from "@/engine/providers/_shared/thinking-off.ts";
import { thinkingProvenance } from "@/engine/providers/_shared/thinking-provenance.ts";
import { type RawToolDecl, readRawToolDecl } from "@/engine/providers/_shared/tool-decl.ts";
import { sanitizeToolResultContent } from "@/engine/providers/_shared/tool-result.ts";
import { type GoRouteFacts, resolveRoute } from "@/engine/providers/opencode-go/routes.ts";
import { asEffortLevel, type EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const MIN_FITTED_COMPLETION_TOKENS = 32_000;
const MIN_COMPLETION_TOKENS = 1;

export type GoContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface GoToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface GoAssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: GoToolCall[];
  reasoning_content?: string;
}

export type GoChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | GoContentPart[] }
  | GoAssistantMessage
  | { role: "tool"; tool_call_id: string; content: string };

export interface GoToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: unknown;
  };
}

export interface GoChatBody {
  model: string;
  messages: GoChatMessage[];
  tools?: GoToolDefinition[];
  stream: true;
  stream_options: { include_usage: true };
  max_completion_tokens: number;
  reasoning_effort?: EffortLevel;
  temperature?: number;
  top_p?: number;
}

/** Strips any context-window suffix (`[1m]`) before sending the bare wire model id. */
export function wireModelId(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

export function maxCompletionTokens(model: string): number {
  return resolveRoute(wireModelId(model)).outputLimit;
}

/**
 * Builds a deterministic OpenAI Chat Completions request body for OpenCode Go.
 * Prefix ordering (system, tools, historical messages) is kept strictly stable
 * across turns so server-side prompt caching reuses the maximum prefix.
 */
export function buildChatBody(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): GoChatBody {
  const wireId = wireModelId(ctx.model);
  const route = resolveRoute(wireId);
  const visionEnabled = isVisionCapable("opencode-go", wireId);
  const preparedMessages = visionEnabled ? messages : stripNonVisionImages(messages);
  const declarations = tools.flatMap((tool) => readRawToolDecl(tool) ?? []);
  const effort = ctx.disableThinking === true ? null : ctx.effort;

  return {
    model: route.id,
    messages: toChatMessages(preparedMessages, ctx),
    ...(declarations.length > 0 ? { tools: toChatTools(declarations) } : {}),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: fittedOutputLimit(route, preparedMessages, tools),
    ...reasoningEffortField(route, effort),
  };
}

/**
 * Normalizes a built body before transport after auxiliary callers (title,
 * memory recall, one-shot completion) may have reshaped it with foreign wire
 * fields (`max_tokens`, `thinking`, `output_config`, `temperature`, `top_p`).
 */
export function wireBody(body: unknown): GoChatBody {
  const built = readBuiltBody(body);
  const route = resolveRoute(wireModelId(built.model));
  const sampling = route.omitSamplingParams
    ? {}
    : {
        ...(built.temperature !== undefined ? { temperature: built.temperature } : {}),
        ...(built.topP !== undefined ? { top_p: built.topP } : {}),
      };
  return {
    model: route.id,
    messages: built.messages,
    ...(built.tools !== undefined && built.tools.length > 0 ? { tools: built.tools } : {}),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: cappedOutputLimit(route, built),
    ...reasoningEffortField(route, built.asksNoThinking ? null : built.reasoningEffort),
    ...sampling,
  };
}

function fittedOutputLimit(route: GoRouteFacts, messages: Message[], tools: unknown[]): number {
  const room = remainingContextTokens({ contextWindow: route.contextWindow, messages, tools });
  return Math.min(route.outputLimit, Math.max(MIN_FITTED_COMPLETION_TOKENS, room));
}

function cappedOutputLimit(route: GoRouteFacts, built: BuiltBody): number {
  const limit = Math.min(route.outputLimit, built.fittedLimit ?? route.outputLimit);
  if (built.callerCap === undefined) return limit;
  const headroom =
    built.asksNoThinking && route.alwaysReasoning ? KEPT_THINKING_HEADROOM_TOKENS : 0;
  return Math.max(MIN_COMPLETION_TOKENS, Math.min(limit, built.callerCap + headroom));
}

function reasoningEffortField(
  route: GoRouteFacts,
  effort: EffortLevel | null | undefined,
): { reasoning_effort: EffortLevel } | Record<never, never> {
  if (effort === null || effort === undefined || !route.efforts.includes(effort)) return {};
  return { reasoning_effort: effort };
}

interface BuiltBody {
  model: string;
  messages: GoChatMessage[];
  tools: GoToolDefinition[] | undefined;
  fittedLimit: number | undefined;
  callerCap: number | undefined;
  asksNoThinking: boolean;
  reasoningEffort: EffortLevel | undefined;
  temperature: number | undefined;
  topP: number | undefined;
}

function readBuiltBody(body: unknown): BuiltBody {
  if (!isRecord(body) || typeof body.model !== "string" || !Array.isArray(body.messages)) {
    throw new Error("opencode-go: the request body was not built by this provider");
  }
  return {
    model: body.model,
    messages: body.messages as GoChatMessage[],
    tools: Array.isArray(body.tools) ? (body.tools as GoToolDefinition[]) : undefined,
    fittedLimit: integerField(body.max_completion_tokens),
    callerCap: integerField(body.max_tokens),
    asksNoThinking: isRecord(body.thinking) && body.thinking.type === "disabled",
    reasoningEffort: asEffortLevel(body.reasoning_effort),
    temperature: numberField(body.temperature),
    topP: numberField(body.top_p),
  };
}

function integerField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function systemText(messages: Message[]): string {
  return messages
    .filter((message) => message.role === "system")
    .map((message) => textOf(message.content))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function toChatMessages(messages: Message[], ctx: RequestContext): GoChatMessage[] {
  const out: GoChatMessage[] = [];
  const system = systemText(messages);
  if (system.length > 0) out.push({ role: "system", content: system });

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      const toolImages = emitToolResults(message.content, out);
      const userParts = collectUserParts(message.content, toolImages);
      if (userParts !== null) out.push({ role: "user", content: userParts });
      continue;
    }
    if (message.role === "assistant") {
      const assistant = assistantMessage(message, ctx);
      if (assistant !== null) out.push(assistant);
      continue;
    }
    if (message.role === "tool") {
      const toolImages = emitToolResults(message.content, out);
      if (toolImages.length > 0) out.push({ role: "user", content: toolImages });
    }
  }
  return out;
}

/**
 * Emits `role: "tool"` messages for tool_result blocks and returns any nested
 * image parts so vision models receive them in a follow-up user message without
 * sending non-string content on `role: "tool"`.
 */
function emitToolResults(blocks: ContentBlock[], out: GoChatMessage[]): GoContentPart[] {
  const images: GoContentPart[] = [];
  for (const block of blocks) {
    if (block.type !== "tool_result") continue;
    const sanitized = sanitizeToolResultContent(block.content);
    if (typeof sanitized === "string") {
      out.push({ role: "tool", tool_call_id: block.tool_use_id, content: sanitized });
      continue;
    }
    const textParts: string[] = [];
    for (const part of sanitized) {
      if (part.type === "text" && typeof part.text === "string") {
        textParts.push(part.text);
      } else if (
        part.type === "image" &&
        isRecord(part.source) &&
        typeof part.source.media_type === "string" &&
        typeof part.source.data === "string"
      ) {
        images.push(imageUrlPart(part.source.media_type, part.source.data));
      }
    }
    const content =
      textParts.length > 0 ? textParts.join("\n") : images.length > 0 ? "[image attached]" : "";
    out.push({ role: "tool", tool_call_id: block.tool_use_id, content });
  }
  return images;
}

function collectUserParts(
  blocks: ContentBlock[],
  extraImages: GoContentPart[],
): string | GoContentPart[] | null {
  const parts: GoContentPart[] = [...extraImages];
  for (const block of blocks) {
    if (block.type === "text" && block.text.length > 0) {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      parts.push(imageUrlPart(block.source.media_type, block.source.data));
    }
  }
  if (parts.length === 0) return null;
  if (parts.some((part) => part.type === "image_url")) return parts;
  return parts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function imageUrlPart(mediaType: string, data: string): GoContentPart {
  return {
    type: "image_url",
    image_url: { url: `data:${mediaType};base64,${data}` },
  };
}

function assistantMessage(message: Message, ctx: RequestContext): GoAssistantMessage | null {
  const content = textOf(message.content);
  const toolCalls: GoToolCall[] = message.content
    .filter(
      (block): block is Extract<ContentBlock, { type: "tool_use" }> => block.type === "tool_use",
    )
    .map((block) => ({
      id: block.id,
      type: "function" as const,
      function: {
        name: block.name,
        arguments:
          typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
      },
    }));
  const reasoning = replayableReasoning(message, ctx);
  if (content.trim().length === 0 && toolCalls.length === 0 && reasoning === null) return null;
  return {
    role: "assistant",
    content:
      content.length > 0 && (content.trim().length > 0 || toolCalls.length === 0) ? content : null,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(reasoning !== null ? { reasoning_content: reasoning } : {}),
  };
}

function replayableReasoning(message: Message, ctx: RequestContext): string | null {
  if (ctx.disableThinking === true) return null;
  if (isReasoningReplayRejected(ctx.sessionId, ctx.provider)) return null;
  const wire = wireModelId(ctx.model);
  const currentAccount = producedAccount(ctx, ctx.provider);
  const text = message.content
    .filter(
      (block): block is Extract<ContentBlock, { type: "thinking" }> => block.type === "thinking",
    )
    .filter((block) => {
      const produced = thinkingProvenance(block, message);
      return (
        produced.producedBy === ctx.provider &&
        produced.producedModel !== undefined &&
        wireModelId(produced.producedModel) === wire &&
        sameAccountFingerprint(produced.producedAccount, currentAccount)
      );
    })
    .map((block) => block.text)
    .join("");
  return text.length > 0 ? text : null;
}

function toChatTools(declarations: RawToolDecl[]): GoToolDefinition[] {
  return declarations.map((declaration) => ({
    type: "function",
    function: {
      name: declaration.name,
      ...(declaration.description !== undefined ? { description: declaration.description } : {}),
      parameters: declaration.parameters,
    },
  }));
}

function textOf(content: ContentBlock[]): string {
  return content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}
