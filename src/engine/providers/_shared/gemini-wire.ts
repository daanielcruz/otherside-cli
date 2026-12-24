import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import { sameAccountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import {
  applyPartialArgs,
  createPartialArgsAssembly,
  type PartialArgsAssembly,
} from "@/engine/providers/_shared/gemini-partial-args.ts";
import { isReasoningReplayRejected } from "@/engine/providers/_shared/reasoning-replay-state.ts";
import { thinkingProvenance } from "@/engine/providers/_shared/thinking-provenance.ts";
import { readRawToolDecl } from "@/engine/providers/_shared/tool-decl.ts";
import { usageFromGemini } from "@/engine/providers/_shared/usage.ts";
import { PARSED_FRAME, type TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";
import { parseSse } from "@/kernel/std/stream/sse.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import { toolResultText } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export interface GeminiPart {
  [k: string]: unknown;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiThinkingConfig {
  thinkingLevel?: string;
  thinkingBudget?: number;
  includeThoughts: boolean;
}

const SYNTHETIC_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

// The server rejects unknown schema fields instead of ignoring them.
const SCHEMA_KEYS_ALLOW = new Set([
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "items",
  "properties",
  "required",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "default",
  "example",
  "anyOf",
  "oneOf",
  "allOf",
  "propertyOrdering",
]);

export function encodeGeminiToolName(name: string): string {
  if (name.startsWith("$")) return `core_${name.slice(1)}`;
  return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128);
}

export function decodeGeminiToolName(name: string): string {
  if (name.startsWith("core_")) return `$${name.slice(5)}`;
  return name;
}

export function geminiSanitizeSchema(node: unknown): unknown {
  if (!isRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (!SCHEMA_KEYS_ALLOW.has(k)) continue;
    if (k === "type" && Array.isArray(v)) {
      const types = v.filter((type) => type !== "null");
      if (types.length === 1) out.type = types[0];
      else if (types.length > 1) out.anyOf = types.map((type) => ({ type }));
    } else if (k === "properties" && isRecord(v)) {
      out[k] = Object.fromEntries(
        Object.entries(v).map(([name, schema]) => [name, geminiSanitizeSchema(schema)]),
      );
    } else if (k === "items") {
      if (Array.isArray(v)) {
        const items = v.map(geminiSanitizeSchema);
        if (items.length === 1) out[k] = items[0];
        else if (items.length > 1) out[k] = { anyOf: items };
      } else {
        out[k] = geminiSanitizeSchema(v);
      }
    } else if (k === "required") {
      if (Array.isArray(v) && isRecord(node.properties)) {
        const properties = node.properties;
        const required = v.filter(
          (name) => typeof name === "string" && Object.hasOwn(properties, name),
        );
        if (required.length > 0) out[k] = required;
      }
    } else if (k === "allOf" || k === "anyOf" || k === "oneOf") {
      out[k] = Array.isArray(v) ? v.map(geminiSanitizeSchema) : v;
    } else if (k === "enum" && Array.isArray(v)) {
      out[k] = v.map((item) => (typeof item === "string" ? item : String(item)));
    } else {
      out[k] = v;
    }
  }
  if (Array.isArray(node.type) && node.type.includes("null")) out.nullable = true;
  if (!("type" in out)) {
    const type = inferredSchemaType(out);
    if (type) out.type = type;
  }
  return out;
}

/** A typeless node's type, read from what it holds: properties, then items. */
function inferredSchemaType(node: Record<string, unknown>): string | undefined {
  if ("properties" in node) return "object";
  if (isRecord(node.items)) return "array";
  return undefined;
}

interface GeminiToolDecl {
  name: string;
  description?: string;
  parameters: unknown;
}

export function geminiToolsToFunctionDeclarations(tools: unknown[]): GeminiPart[] {
  const decls: GeminiToolDecl[] = [];
  for (const t of tools) {
    const fields = readRawToolDecl(t);
    if (!fields) continue;
    const name = encodeGeminiToolName(fields.name);
    const description = fields.description;
    const parameters = geminiSanitizeSchema(fields.parameters);
    const decl: GeminiToolDecl = { name, parameters };
    if (description !== undefined) decl.description = description;
    decls.push(decl);
  }
  if (decls.length === 0) return [];
  return [{ functionDeclarations: decls }];
}

function geminiBlockText(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function geminiCollectToolUseNames(messages: Message[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "tool_use") out.set(block.id, block.name);
    }
  }
  return out;
}

function geminiToolResponsePart(
  r: Extract<ContentBlock, { type: "tool_result" }>,
  toolNames: Map<string, string>,
  wrapOutput: boolean,
  supportsPdf: boolean,
): GeminiPart {
  const text =
    supportsPdf && Array.isArray(r.content)
      ? toolResultText(r.content.filter((part) => part.type !== "pdf"))
      : toolResultText(r.content);
  let response: unknown;
  if (wrapOutput) {
    // A failed call's text goes out as its error, any other as its output.
    response = r.is_error === true ? { error: text } : { output: text };
  } else {
    try {
      const parsed = JSON.parse(text);
      response =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { output: text };
    } catch {
      response = { output: text };
    }
  }
  return {
    functionResponse: {
      id: r.tool_use_id,
      name: encodeGeminiToolName(toolNames.get(r.tool_use_id) ?? r.tool_use_id),
      response,
    },
  };
}

// The PDFs and images a tool result carries, as inline data parts.
function toolResultMediaParts(
  result: Extract<ContentBlock, { type: "tool_result" }>,
  supportsPdf: boolean,
): GeminiPart[] {
  if (!Array.isArray(result.content)) return [];
  const pdfs = supportsPdf
    ? result.content
        .filter((part): part is Extract<typeof part, { type: "pdf" }> => part.type === "pdf")
        .map((part) => ({ inlineData: { mimeType: "application/pdf", data: part.source.data } }))
    : [];
  const images = result.content
    .filter((part): part is Extract<typeof part, { type: "image" }> => part.type === "image")
    .map((part) => ({ inlineData: { mimeType: part.source.media_type, data: part.source.data } }));
  return [...pdfs, ...images];
}

/**
 * Adds a tool result to the history. Results of one turn share a content; on a
 * model-authored layout they ride in a `model` content with their media nested
 * inside the response, otherwise in a `user` content with the media after every
 * response of the turn.
 */
function appendToolResult(
  contents: GeminiContent[],
  result: Extract<ContentBlock, { type: "tool_result" }>,
  toolNames: Map<string, string>,
  framing: GeminiFraming | undefined,
): void {
  const supportsPdf = framing?.supportsPdf ?? false;
  const response = geminiToolResponsePart(
    result,
    toolNames,
    framing?.wrapToolOutput ?? false,
    supportsPdf,
  );
  const media = toolResultMediaParts(result, supportsPdf);
  if (framing?.toolResultsAsModel) {
    if (media.length > 0) (response.functionResponse as Record<string, unknown>).parts = media;
    appendToolResponse(contents, response, "model");
    return;
  }
  appendToolResponse(contents, response, "user").parts.push(...media);
}

function isFunctionResponse(part: GeminiPart): boolean {
  return "functionResponse" in part;
}

function isInlineData(part: GeminiPart): boolean {
  return "inlineData" in part;
}

/**
 * Responses join the content a turn's results opened, ahead of the media already
 * in it: a part between two responses splits the batch, and the service then
 * finds the later calls of that turn without a result right after them.
 */
function appendToolResponse(
  contents: GeminiContent[],
  response: GeminiPart,
  role: GeminiContent["role"],
): GeminiContent {
  const last = contents[contents.length - 1];
  const opensWithToolResponse = last?.parts[0] !== undefined && isFunctionResponse(last.parts[0]);
  if (
    last &&
    last.role === role &&
    opensWithToolResponse &&
    last.parts.every((part) => isFunctionResponse(part) || isInlineData(part))
  ) {
    const firstMedia = last.parts.findIndex((part) => !isFunctionResponse(part));
    last.parts.splice(firstMedia === -1 ? last.parts.length : firstMedia, 0, response);
    return last;
  }
  const content: GeminiContent = { role, parts: [response] };
  contents.push(content);
  return content;
}

/** Adds a user text block; when joining, it extends the text part right before it. */
function appendUserText(parts: GeminiPart[], text: string, join: boolean): void {
  const last = parts.at(-1);
  if (join && last && typeof last.text === "string") last.text = `${last.text}\n${text}`;
  else parts.push({ text });
}

/** Whether this block closes an input the user stopped before any reply, with more input after it. */
function endsUnansweredInput(
  msg: Message,
  block: ContentBlock,
  framing: GeminiFraming | undefined,
): boolean {
  if (block.type !== "text" || framing?.closesInput?.(block.text) !== true) return false;
  const index = msg.content.indexOf(block);
  const hasToolResult = msg.content.some((b) => b.type === "tool_result");
  return index > 0 && index < msg.content.length - 1 && !hasToolResult;
}

/** Puts a reply's signature on its first part that is not thought text, or on its only part. */
function signFirstReplyPart(parts: GeminiPart[], signature: string | undefined): void {
  const signed = parts.find((part) => part.thought !== true) ?? parts[0];
  if (signed) signed.thoughtSignature = signature;
}

export interface GeminiContentsResult {
  systemText: string;
  contents: GeminiContent[];
}

export function geminiBuildContents(
  messages: Message[],
  sessionContext?: string | undefined,
  framing?: GeminiFraming,
): GeminiContentsResult {
  const contents: GeminiContent[] = [];
  let systemText = "";
  let conversationStarted = false;
  const toolNames = geminiCollectToolUseNames(messages);

  if (sessionContext && sessionContext.length > 0) {
    contents.push({ role: "user", parts: [{ text: sessionContext }] });
  }

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = geminiBlockText(msg.content);
      if (text.length > 0) {
        if (conversationStarted) contents.push({ role: "user", parts: [{ text }] });
        else systemText = systemText.length > 0 ? `${systemText}\n\n${text}` : text;
      }
      continue;
    }
    conversationStarted = true;
    if (msg.role === "user") {
      const parts: GeminiPart[] = [];
      for (const b of msg.content) {
        if (b.type === "text" && b.text.length > 0) {
          appendUserText(parts, b.text, framing?.joinUserText ?? false);
          if (endsUnansweredInput(msg, b, framing)) {
            contents.push({ role: "user", parts: parts.splice(0) });
          }
        } else if (b.type === "image" || b.type === "audio") {
          parts.push({
            inlineData: { mimeType: b.source.media_type, data: b.source.data },
          });
        }
      }
      const toolResults = msg.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result",
      );
      for (const r of toolResults) appendToolResult(contents, r, toolNames, framing);
      if (parts.length > 0) {
        contents.push({ role: "user", parts });
      }
      continue;
    }
    if (msg.role === "assistant") {
      const parts: GeminiPart[] = [];
      // Thinking replay is judged by the block's own provenance — a rebuilt
      // message can carry blocks from several producers, so a foreign block
      // never replays even inside a gemini-stamped message. Messages without
      // a same-family block fall back to the message stamp (synthetic
      // signature attach for tool-only turns keeps working).
      const thinkingBlock = msg.content.find(
        (b): b is Extract<ContentBlock, { type: "thinking" }> =>
          b.type === "thinking" &&
          thinkingProvenance(b, msg).producedBy === (framing?.currentProvider ?? "antigravity"),
      );
      const produced = thinkingBlock ? thinkingProvenance(thinkingBlock, msg) : msg;
      const sameFamily = produced.producedBy === (framing?.currentProvider ?? "antigravity");
      const activeModel = framing?.currentModel;
      const sameModel =
        typeof activeModel === "string" &&
        activeModel.length > 0 &&
        produced.producedModel === activeModel;
      // A stored thought signature only replays when produced by the same
      // credential that signs this request; cross-account replay is invalid.
      const sameAccount = sameAccountFingerprint(produced.producedAccount, framing?.currentAccount);
      // Provenance cannot tell whether the context a signature was bound to
      // still exists — compaction and turns from another route rewrite it.
      // The API says so instead, and the guard carries that answer back here.
      const suppressReplay = framing?.suppressReasoningReplay ?? false;
      const thinkingSignature =
        !suppressReplay &&
        sameFamily &&
        sameModel &&
        sameAccount &&
        thinkingBlock &&
        typeof thinkingBlock.signature === "string" &&
        thinkingBlock.signature.length > 0
          ? thinkingBlock.signature
          : undefined;
      const targetUsedClaude = framing?.targetUsedClaude ?? false;
      const replayThoughtSignature =
        thinkingSignature ?? (targetUsedClaude ? undefined : SYNTHETIC_THOUGHT_SIGNATURE);
      if (
        framing?.replayThinking &&
        !(framing.signFinalText ?? false) &&
        !suppressReplay &&
        sameFamily &&
        thinkingBlock &&
        thinkingBlock.text.length > 0 &&
        replayThoughtSignature !== undefined
      ) {
        parts.push({
          text: thinkingBlock.text,
          thought: true,
          thoughtSignature: replayThoughtSignature,
        });
      }
      const text = geminiBlockText(msg.content);
      const toolUses = msg.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use",
      );
      // A reply with no tool call replays its thought text ahead of its text and
      // carries its signature on the first part that is not the thought.
      const signsReply =
        (framing?.signFinalText ?? false) &&
        toolUses.length === 0 &&
        thinkingSignature !== undefined;
      const thoughtText = thinkingBlock?.text ?? "";
      if (signsReply && thoughtText.trim().length > 0) {
        parts.push({ text: thoughtText, thought: true });
      }
      // Blank model text is not a part; any other text goes out as written.
      if (text.trim().length > 0) parts.push({ text });
      if (signsReply) signFirstReplyPart(parts, thinkingSignature);
      const attachSignature = sameFamily || (framing?.alwaysSignFunctionCall ?? false);
      let attachedThoughtSignature = false;
      for (const tu of toolUses) {
        const args =
          typeof tu.input === "object" && tu.input !== null
            ? tu.input
            : tu.input === undefined
              ? {}
              : tu.input;
        const part: GeminiPart = { functionCall: { id: tu.id, name: tu.name, args } };
        if (!attachedThoughtSignature && attachSignature && replayThoughtSignature !== undefined) {
          part.thoughtSignature = replayThoughtSignature;
          attachedThoughtSignature = true;
        }
        parts.push(part);
      }
      if (parts.length === 0) parts.push({ text: "" });
      contents.push({ role: "model", parts });
      continue;
    }
    if (msg.role === "tool") {
      const toolResults = msg.content.filter(
        (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result",
      );
      for (const r of toolResults) appendToolResult(contents, r, toolNames, framing);
    }
  }

  return { systemText, contents };
}

export interface GeminiFraming {
  replayThinking?: boolean;
  /** Tool results ride in `model` contents, with their media nested in the response. */
  toolResultsAsModel?: boolean;
  /**
   * The thought text is not replayed; the signature rides on the first tool call,
   * or on the final text when the reply called no tool.
   */
  signFinalText?: boolean;
  wrapToolOutput?: boolean;
  /** Adjacent text blocks of a user message go out as one text part. */
  joinUserText?: boolean;
  /**
   * Text that ends one user input inside a message holding several: what
   * follows it goes out as a user content of its own.
   */
  closesInput?: (text: string) => boolean;
  alwaysSignFunctionCall?: boolean;
  /** Set once the API rejected a replayed signature: only the placeholder ships. */
  suppressReasoningReplay?: boolean;
  currentProvider?: RequestContext["provider"];
  currentModel?: string;
  currentAccount?: string;
  targetUsedClaude?: boolean;
  supportsPdf?: boolean;
}

export interface GeminiRequestInput {
  ctx: RequestContext;
  messages: Message[];
  tools: unknown[];
  thinkingConfig: GeminiThinkingConfig | null;
  sessionContext?: string | undefined;
  framing?: GeminiFraming;
}

export function buildGeminiRequest(input: GeminiRequestInput): GeminiContentsResult & {
  body: Record<string, unknown>;
} {
  // Derived fresh at request build so a credential switch (even mid-turn
  // from another client) gates signature replay on the very next request.
  const currentAccount = producedAccount(input.ctx, input.ctx.provider);
  const framing: GeminiFraming = {
    ...input.framing,
    currentProvider: input.ctx.provider,
    currentModel: input.ctx.model,
    ...(currentAccount ? { currentAccount } : {}),
    suppressReasoningReplay: isReasoningReplayRejected(input.ctx.sessionId, input.ctx.provider),
  };
  const { systemText, contents } = geminiBuildContents(
    input.messages,
    input.sessionContext,
    framing,
  );

  const body: Record<string, unknown> = { contents };

  if (systemText.length > 0) {
    body.systemInstruction = { parts: [{ text: systemText }] };
  }

  const toolsArr = geminiToolsToFunctionDeclarations(input.tools);
  if (toolsArr.length > 0) {
    body.tools = toolsArr;
  }

  const generationConfig: Record<string, unknown> = {};
  const thinking = input.thinkingConfig;
  if (thinking) {
    const tc: Record<string, unknown> = {
      includeThoughts:
        input.ctx.disableThinking === true || input.ctx.suppressThinkingSummary === true
          ? false
          : thinking.includeThoughts,
    };
    if (thinking.thinkingLevel !== undefined) tc.thinkingLevel = thinking.thinkingLevel;
    if (thinking.thinkingBudget !== undefined) tc.thinkingBudget = thinking.thinkingBudget;
    generationConfig.thinkingConfig = tc;
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return { systemText, contents, body };
}

export function mapGeminiFinishReason(reason: string, sawTool: boolean): string {
  switch (reason) {
    case "STOP":
      return sawTool ? "tool_calls" : "stop";
    case "MAX_TOKENS":
      return "length";
    // A safety or content filter withheld the reply: the turn has nothing usable.
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
    case "MODEL_ARMOR":
    case "IMAGE_SAFETY":
    case "IMAGE_PROHIBITED_CONTENT":
    case "IMAGE_RECITATION":
      return "refusal";
    // A call the service could not read ends as a tool turn, so the turn's
    // unreadable-call recovery asks once and then reports it.
    case "MALFORMED_FUNCTION_CALL":
      return "tool_calls";
    case "LANGUAGE":
    case "OTHER":
      return "stop";
    default:
      return "stop";
  }
}

/** A function call whose frame said `willContinue`: more argument pieces follow. */
interface GeminiOpenCall {
  id: string;
  name: string;
  assembly: PartialArgsAssembly;
}

function completeCall(call: GeminiOpenCall): ProviderEvent {
  return { kind: "tool_call_complete", id: call.id, name: call.name, input: call.assembly.args };
}

interface GeminiPromptBlock {
  reason: string;
  explanation: unknown;
}

// The service also blocks a prompt under an unnamed reason: it is a block only
// when no finished reply comes with it.
const UNNAMED_BLOCK_REASONS: ReadonlySet<string> = new Set([
  "BLOCK_REASON_UNSPECIFIED",
  "BLOCKED_REASON_UNSPECIFIED",
]);

function blockedReply(reason: string, explanation: unknown): ProviderEvent {
  const refusal =
    typeof explanation === "string" && explanation.trim().length > 0
      ? explanation
      : `The service blocked this request (${reason}).`;
  return { kind: "message_stop", stop_reason: "refusal", refusal };
}

/** The service's own text, in place of model output, for a prompt it refused to submit. */
const PROMPT_REFUSED_NOTICE =
  "The prompt could not be submitted. The prompt contains sensitive words that violate Google's [Generative AI Prohibited Use policy](https://policies.google.com/terms/generative-ai/use-policy). Try rephrasing the prompt. If you think this was an error, [send feedback](https://ai.google.dev/gemini-api/docs/troubleshooting).";

function submissionRefusal(candidate: Record<string, unknown>): string | undefined {
  if (candidate.finishReason) return undefined;
  const content = candidate.content;
  if (!isRecord(content) || content.role || !Array.isArray(content.parts)) return undefined;
  if (content.parts.length !== 1) return undefined;
  const part = content.parts[0];
  if (!isRecord(part) || typeof part.text !== "string" || part.thought) return undefined;
  return part.text === PROMPT_REFUSED_NOTICE ? part.text : undefined;
}

/** Only a `STOP` proves a normal end; a stop read leniently from any other reason says so. */
function finishedReply(finishReason: string, stopReason: string): ProviderEvent {
  return stopReason === "stop" && finishReason !== "STOP"
    ? { kind: "message_stop", stop_reason: stopReason, unconfirmedEnd: { finishReason } }
    : { kind: "message_stop", stop_reason: stopReason };
}

export interface GeminiResponseErrorHandlers {
  onRateLimit(body: string): never;
  onHttpError(code: number, body: string): never;
}

export function translateGeminiResponse(
  raw: AsyncIterable<Uint8Array>,
  handlers: GeminiResponseErrorHandlers,
): AsyncIterable<TranslatedEvent> {
  return geminiResponseGenerator(raw, handlers);
}

async function* geminiResponseGenerator(
  raw: AsyncIterable<Uint8Array>,
  handlers: GeminiResponseErrorHandlers,
): AsyncIterable<TranslatedEvent> {
  let started = false;
  let finished = false;
  let sawTool = false;
  let sawContent = false;
  let candidateCount = 0;
  let submissionNotice: string | undefined;
  let toolCounter = 0;
  let lastUsageMetadata: Record<string, unknown> | undefined;
  let openCall: GeminiOpenCall | null = null;
  // A reply that finished before any usage arrived: its counters come in a later frame.
  let heldStop: ProviderEvent | null = null;
  let unnamedBlock: GeminiPromptBlock | undefined;

  for await (const ev of parseSse(raw)) {
    if (!ev.data) continue;
    if (finished && !heldStop) continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const response = (payload.response ?? payload) as Record<string, unknown>;
    if (heldStop) {
      const usage = usageFromGemini(response.usageMetadata);
      if (!usage) continue;
      yield usage;
      yield heldStop;
      heldStop = null;
      continue;
    }
    // Usage-only frames and empty candidates yield no event of their own, yet
    // each one is the model still generating.
    yield PARSED_FRAME;

    if (!started) {
      started = true;
      yield { kind: "message_start" };
    }

    if (typeof response.usageMetadata === "object" && response.usageMetadata !== null) {
      lastUsageMetadata = {
        ...lastUsageMetadata,
        ...(response.usageMetadata as Record<string, unknown>),
      };
    }

    if (typeof payload.error === "object" && payload.error !== null) {
      const err = payload.error as Record<string, unknown>;
      const status = typeof err.status === "string" ? err.status : "";
      const code = typeof err.code === "number" ? err.code : 0;
      const body = JSON.stringify({ error: err });
      if (status === "RESOURCE_EXHAUSTED" || code === 429) {
        handlers.onRateLimit(body);
      }
      handlers.onHttpError(code || 500, body);
    }

    const feedback = isRecord(response.promptFeedback) ? response.promptFeedback : undefined;
    const blockReason = feedback?.blockReason;
    if (typeof blockReason === "string" && blockReason) {
      const block: GeminiPromptBlock = {
        reason: blockReason,
        explanation: feedback?.blockReasonMessage,
      };
      if (!UNNAMED_BLOCK_REASONS.has(blockReason)) {
        const usage = usageFromGemini(lastUsageMetadata);
        if (usage) yield usage;
        yield blockedReply(block.reason, block.explanation);
        return;
      }
      unnamedBlock ??= block;
    }

    const candidates = Array.isArray(response.candidates)
      ? (response.candidates as Array<Record<string, unknown>>)
      : [];

    for (const cand of candidates) {
      candidateCount++;
      if (candidateCount === 1) submissionNotice = submissionRefusal(cand);
      const content = (cand.content ?? {}) as Record<string, unknown>;
      const parts = Array.isArray(content.parts)
        ? (content.parts as Array<Record<string, unknown>>)
        : [];
      for (const part of parts) {
        if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) {
          yield { kind: "thinking_signature", signature: part.thoughtSignature };
        }
        if (typeof part.text === "string" && part.text.length > 0) {
          sawContent = true;
          if (part.thought === true) {
            yield { kind: "thinking_delta", text: part.text };
          } else {
            yield { kind: "text_delta", text: part.text };
          }
          continue;
        }
        const fc = part.functionCall as Record<string, unknown> | undefined;
        if (!fc || typeof fc !== "object") continue;
        const name = typeof fc.name === "string" ? fc.name : "";
        // A frame without a name carries more argument pieces for the open call.
        if (!name) {
          if (!openCall) continue;
          applyPartialArgs(openCall.assembly, fc.partialArgs);
          if (fc.willContinue !== true) {
            yield completeCall(openCall);
            openCall = null;
          }
          continue;
        }
        if (openCall) {
          yield completeCall(openCall);
          openCall = null;
        }
        const args = isRecord(fc.args) ? fc.args : (Object.create(null) as Record<string, unknown>);
        const fcId = typeof fc.id === "string" && fc.id.length > 0 ? fc.id : null;
        const id = fcId ?? `${name}_${Date.now()}_${toolCounter++}`;
        sawTool = true;
        sawContent = true;
        const call: GeminiOpenCall = {
          id,
          name: decodeGeminiToolName(name),
          assembly: createPartialArgsAssembly(args),
        };
        applyPartialArgs(call.assembly, fc.partialArgs);
        yield { kind: "tool_call_start", id, name: call.name };
        if (fc.willContinue === true) openCall = call;
        else yield completeCall(call);
      }

      const fr = typeof cand.finishReason === "string" ? cand.finishReason : "";
      if (fr && fr !== "FINISH_REASON_UNSPECIFIED") {
        finished = true;
        if (openCall) {
          yield completeCall(openCall);
          openCall = null;
        }
        const usage = usageFromGemini(lastUsageMetadata);
        if (usage) yield usage;
        const stopReason = mapGeminiFinishReason(fr, sawTool);
        if (stopReason === "refusal") {
          yield blockedReply(fr, cand.finishMessage);
          return;
        }
        if (unnamedBlock && !sawContent) {
          yield blockedReply(unnamedBlock.reason, unnamedBlock.explanation);
          return;
        }
        if (usage) yield finishedReply(fr, stopReason);
        else heldStop = finishedReply(fr, stopReason);
        break;
      }
    }
  }

  if (heldStop) yield heldStop;

  if (!finished) {
    if (candidateCount === 1 && submissionNotice && !lastUsageMetadata) {
      yield blockedReply("PROHIBITED_CONTENT", submissionNotice);
      return;
    }
    // A reply the service flagged and then never finished was withheld, not dropped.
    if (unnamedBlock) {
      const usage = usageFromGemini(lastUsageMetadata);
      if (usage) yield usage;
      yield blockedReply(unnamedBlock.reason, unnamedBlock.explanation);
      return;
    }
    if (sawContent) {
      handlers.onHttpError(
        500,
        JSON.stringify({
          error: { type: "api_error", message: "stream closed before finishReason" },
        }),
      );
    }
    // Content without a finish reason, every tool call included, failed above:
    // what ends here carried at most thought signatures or usage, so it is an
    // empty stop that never claims to be complete.
    const usage = usageFromGemini(lastUsageMetadata);
    if (usage) yield usage;
    yield { kind: "message_stop", stop_reason: "stop", unconfirmedEnd: {} };
  }
}
