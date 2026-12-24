import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import { QuotaExhaustedError } from "@/engine/providers/_shared/retry.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  assembleProviderTurn,
  getAssembledTurn,
  type ProviderToolDeclaration,
  sanitizeMessages,
} from "@/engine/translator/index.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import type { ComposedHarness, InjectionQueue } from "@/harness/composer/injections.ts";
import { buildCompactSummaryPrompt } from "@/harness/routines/compact/index.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { groupByApiRound, trimHeadGroupsByCount } from "./grouping.ts";
import { MICRO_COMPACT_CLEARED_MESSAGE } from "./micro.ts";
import { estimateConversationTokens, type UsageSnapshot } from "./token-count.ts";

export class EmptyCompactSummaryError extends Error {
  constructor() {
    super("compact summary fork returned empty text");
    this.name = "EmptyCompactSummaryError";
  }
}

export class CompactPromptTooLongError extends Error {
  readonly tokenGap: number | undefined;
  constructor(tokenGap?: number) {
    super("compact summary fork rejected payload as too long after retries");
    this.name = "CompactPromptTooLongError";
    this.tokenGap = tokenGap;
  }
}

export class CompactStreamError extends Error {
  constructor(reason: string) {
    super(`compact summary fork stream error: ${reason}`);
    this.name = "CompactStreamError";
  }
}

export class CompactRefusalError extends Error {
  constructor(reason?: string) {
    super(reason ? `compaction refused: ${reason}` : "compaction refused");
    this.name = "CompactRefusalError";
  }
}

const COMPACT_MAX_OUTPUT_TOKENS = 32_000;
const COMPACT_SUMMARY_RETRY_DELAY_MS = 2_000;

const EMPTY_INJECTIONS: InjectionQueue = {
  drain: () => [],
  peek: () => [],
  push: () => {},
  clear: () => {},
};

/** Fold the compact directive into the last user message (ref wire layout). */
export function appendCompactDirective(messages: Message[], directive: string): Message[] {
  const block = { type: "text" as const, text: directive };
  if (messages.length === 0) {
    return [{ role: "user", content: [block] }];
  }
  const last = messages[messages.length - 1];
  if (last?.role === "user") {
    return [...messages.slice(0, -1), { ...last, content: [...last.content, block] }];
  }
  return [...messages, { role: "user", content: [block] }];
}

function emptyHarness(): ComposedHarness {
  return { layers: [], combined: "", systemBlocks: [], userPrepend: [], midSystemPromotion: "off" };
}

function resolveSummaryHarness(
  ctx: RequestContext,
  messages: Message[],
  harness?: ComposedHarness,
): ComposedHarness {
  if (harness) return harness;
  const cached = getAssembledTurn(ctx.sessionId);
  if (cached?.harness) return cached.harness;
  // Rebuild the real agent system so the summary request shares the conversation
  // prompt-cache prefix. Never invent a summarizer-specific system prompt.
  try {
    const provider = providers.get(ctx.provider);
    return assembleProviderTurn({
      ctx,
      provider,
      messages,
      injections: EMPTY_INJECTIONS,
      config: resolveConfig(ctx.cwd),
    }).harness;
  } catch {
    // Test fakes / incomplete providers: compose with an empty harness rather
    // than inventing a summarizer-specific system string.
    return emptyHarness();
  }
}

const MAX_PTL_RETRIES = 3;
const PTL_RETRY_FALLBACK_DROP_FRACTION = 0.2;
const PTL_PATTERNS = [/prompt is too long/i, /context length/i, /maximum context/i, /HTTP 400/i];
const PTL_RETRY_MARKER = "[earlier conversation truncated for compaction retry]";

function gapFrom(actualRaw: string | undefined, limitRaw: string | undefined): number | undefined {
  const actual = Number.parseInt(actualRaw ?? "", 10);
  const limit = Number.parseInt(limitRaw ?? "", 10);
  if (!Number.isFinite(actual) || !Number.isFinite(limit)) return undefined;
  const gap = actual - limit;
  return gap > 0 ? gap : undefined;
}

export function parsePtlTokenGap(msg: string): number | undefined {
  const anthropic = msg.match(/prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i);
  if (anthropic) return gapFrom(anthropic[1], anthropic[2]);
  const openaiCtx = msg.match(
    /maximum context length is\s*(\d+)\s*tokens?.*?resulted in\s*(\d+)\s*tokens?/is,
  );
  if (openaiCtx) return gapFrom(openaiCtx[2], openaiCtx[1]);
  const openaiInput = msg.match(/your input of\s*(\d+)\s*tokens?\s*exceeds.*?(\d+)\s*token/is);
  if (openaiInput) return gapFrom(openaiInput[1], openaiInput[2]);
  const googleInput = msg.match(/input token count\s*\((\d+)\)\s*exceeds.*?\((\d+)\)/is);
  if (googleInput) return gapFrom(googleInput[1], googleInput[2]);
  return undefined;
}

export const PTL_RETRY_MARKER_TEXT = PTL_RETRY_MARKER;

function stripLeadingPtlMarker(messages: Message[]): Message[] {
  const head = messages[0];
  if (
    head &&
    head.role === "user" &&
    head.content.length === 1 &&
    head.content[0]?.type === "text" &&
    head.content[0].text === PTL_RETRY_MARKER
  ) {
    return messages.slice(1);
  }
  return messages;
}

function ensureUserLeading(messages: Message[]): Message[] {
  if (messages.length === 0) return messages;
  const first = messages[0];
  if (first?.role === "assistant") {
    return [{ role: "user", content: [{ type: "text", text: PTL_RETRY_MARKER }] }, ...messages];
  }
  return messages;
}

export interface SummarizeResult {
  summary: string;
  droppedMessages: number;
  preTokens: number;
  usage?: UsageSnapshot;
}

/**
 * Asks for the summary over the conversation exactly as its turns sent it, images
 * included, so the request reads the turns' cached prefix and the thinking tied to it
 * stays valid. Only when that request fails is it sent again without the images.
 */
export async function summarizeConversation(
  ctx: RequestContext,
  messages: Message[],
  tools: ProviderToolDeclaration[],
  customInstructions?: string,
  onEvent?: (ev: ProviderEvent) => void,
  harness?: ComposedHarness | null,
): Promise<SummarizeResult> {
  const summarize = async (sent: Message[]): Promise<SummarizeResult> => ({
    ...(await summarizeConversationAttempt(ctx, sent, tools, customInstructions, onEvent, harness)),
    preTokens: estimateConversationTokens(messages),
  });
  try {
    return await summarize(messages);
  } catch (err) {
    if (
      isCancellationError(err, ctx.abortSignal) ||
      err instanceof QuotaExhaustedError ||
      err instanceof CompactRefusalError
    )
      throw err;
    await waitForSummaryRetry(ctx.abortSignal);
    return summarize(dropImageBlocksFromMessages(messages));
  }
}

async function summarizeConversationAttempt(
  ctx: RequestContext,
  messages: Message[],
  tools: ProviderToolDeclaration[],
  customInstructions?: string,
  onEvent?: (ev: ProviderEvent) => void,
  harnessOverride?: ComposedHarness | null,
): Promise<Omit<SummarizeResult, "preTokens">> {
  const provider = providers.get(ctx.provider);
  // Keep the conversation envelope (thinking/effort/agentic) so the summary
  // request reuses the same cached prefix as a normal turn. The compact
  // request sends thinking enabled+summarized — never disableThinking.
  const compactCtx: RequestContext = { ...ctx, isCompaction: true };
  const compactPrompt = buildCompactSummaryPrompt(
    customInstructions,
    provider.promptAdapter().compactSummaryPrompt,
  );
  // `null` signals a subagent whose leading system message is already composed
  // in `messages[0]`; skip main-harness resolution and composeMessages so the
  // summary shares the subagent's own prompt-cache prefix.
  const harness =
    harnessOverride === null ? null : resolveSummaryHarness(ctx, messages, harnessOverride);

  // Strip the leading system message before the retry loop so PTL head-trimming
  // only drops conversation rounds and never evicts the subagent system prompt.
  const leadingSystem = harness === null && messages[0]?.role === "system" ? messages[0] : null;
  let working = leadingSystem ? messages.slice(1) : messages;
  const sanitizeOptions =
    tools.length > 0
      ? {
          preserveToolReferences: isClaudeMessagesRoute(provider.id),
          declaredToolNames: new Set(tools.map((t) => t.name)),
        }
      : undefined;
  let dropped = 0;
  let lastTokenGap: number | undefined;

  for (let attempt = 0; attempt <= MAX_PTL_RETRIES; attempt++) {
    try {
      // Fold the directive into the last user content array (not a new message)
      // so the prefix through the last assistant remains a prompt-cache hit.
      const appended = appendCompactDirective(working, compactPrompt);
      const sanitized = sanitizeOptions
        ? sanitizeMessages(appended, sanitizeOptions)
        : sanitizeMessages(appended);
      const composed =
        harness === null
          ? leadingSystem
            ? [leadingSystem, ...sanitized]
            : sanitized
          : provider.composeMessages(harness, sanitized, compactCtx);
      const withCache = provider.applyTrailingCacheControl
        ? provider.applyTrailingCacheControl(composed, compactCtx)
        : composed;
      const buildBody = (): unknown =>
        clampSummaryRequest(provider.translateRequest(compactCtx, withCache, tools), ctx.provider);
      let text = "";
      let streamError: string | null = null;
      const usage: UsageSnapshot = {
        inputTokens: 0,
        outputTokens: 0,
        thoughtTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      };
      for await (const ev of streamWithRetry(compactCtx, provider, buildBody)) {
        if (onEvent) onEvent(ev);
        if (ev.kind === "text_delta") text += ev.text;
        if (ev.kind === "usage") {
          if (ev.inputTokens !== undefined) usage.inputTokens = ev.inputTokens;
          if (ev.outputTokens !== undefined) usage.outputTokens = ev.outputTokens;
          if (ev.thoughtTokens !== undefined) usage.thoughtTokens = ev.thoughtTokens;
          if (ev.cacheCreationInputTokens !== undefined)
            usage.cacheCreationInputTokens = ev.cacheCreationInputTokens;
          if (ev.cacheReadInputTokens !== undefined)
            usage.cacheReadInputTokens = ev.cacheReadInputTokens;
          if (ev.contextTokens !== undefined) usage.contextTokens = ev.contextTokens;
        }
        if (ev.kind === "stream_reset") {
          text = "";
          streamError = null;
          usage.inputTokens = 0;
          usage.outputTokens = 0;
          usage.thoughtTokens = 0;
          usage.cacheCreationInputTokens = 0;
          usage.cacheReadInputTokens = 0;
          delete usage.contextTokens;
        }
        if (ev.kind === "error") streamError = ev.error;
        if (ev.kind === "quota_exhausted") {
          throw new QuotaExhaustedError({
            provider: ev.provider,
            model: ev.model,
            resetEpochMs: ev.resetEpochMs,
            message: ev.message,
          });
        }
        if (ev.kind === "message_stop") {
          if (ev.stop_reason === "refusal") throw new CompactRefusalError(ev.refusal);
          if (ev.stop_reason === "cancelled") {
            const cancellation = new Error("compaction cancelled");
            cancellation.name = "AbortError";
            throw cancellation;
          }
          break;
        }
      }
      if (text.trim().length === 0) {
        if (streamError !== null) throw new CompactStreamError(streamError);
        throw new EmptyCompactSummaryError();
      }
      const hasSpend = usage.inputTokens > 0 || usage.outputTokens > 0;
      return {
        summary: text,
        droppedMessages: dropped,
        ...(hasSpend ? { usage } : {}),
      };
    } catch (err) {
      const isPtl = isContextOverflowError(err);
      const retryable = isPtl || isRetryableStreamError(err);
      if (!retryable || attempt >= MAX_PTL_RETRIES) {
        throw err;
      }
      // The images go before any round does: they are what the summary needs least.
      const withoutImages = dropImageBlocksFromMessages(working);
      if (withoutImages.some((message, index) => message !== working[index])) {
        working = withoutImages;
        attempt -= 1;
        continue;
      }
      // Only a request that is too long gets shorter; a failing service is asked again for all of it.
      if (!isPtl) continue;
      const errMsg = err instanceof Error ? err.message : String(err ?? "");
      const tokenGap = parsePtlTokenGap(errMsg);
      if (tokenGap !== undefined) lastTokenGap = tokenGap;
      const stripped = stripLeadingPtlMarker(working);
      const groups = groupByApiRound(stripped);
      const groupCount = groups.length;
      let groupsToDrop: number;
      if (tokenGap !== undefined) {
        let acc = 0;
        groupsToDrop = 0;
        for (const g of groups) {
          acc += estimateConversationTokens(g);
          groupsToDrop += 1;
          if (acc >= tokenGap) break;
        }
      } else {
        groupsToDrop = Math.max(1, Math.floor(groupCount * PTL_RETRY_FALLBACK_DROP_FRACTION));
      }
      groupsToDrop = Math.min(groupsToDrop, Math.max(0, groupCount - 1));
      if (groupsToDrop < 1) {
        const cleared = clearOldestToolResultsInSingleRound(stripped);
        if (!cleared) throw new CompactPromptTooLongError(lastTokenGap);
        working = ensureUserLeading(cleared);
        continue;
      }
      const next = trimHeadGroupsByCount(stripped, groupsToDrop);
      if (next.droppedGroups === 0) throw new CompactPromptTooLongError(lastTokenGap);
      working = ensureUserLeading(next.messages);
      dropped += next.droppedMessages;
    }
  }
  throw new CompactPromptTooLongError(lastTokenGap);
}

function isCancellationError(err: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) return true;
  if (!(err instanceof Error)) return false;
  return err.name === "AbortError" || err.message === "aborted";
}

async function waitForSummaryRetry(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) throw new Error("aborted");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, COMPACT_SUMMARY_RETRY_DELAY_MS);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function clampSummaryRequest(body: unknown, provider?: RequestContext["provider"]): unknown {
  if (
    provider === "anthropic" ||
    !isRecord(body) ||
    typeof body.max_tokens !== "number" ||
    body.max_tokens <= COMPACT_MAX_OUTPUT_TOKENS
  ) {
    return body;
  }
  return { ...body, max_tokens: COMPACT_MAX_OUTPUT_TOKENS };
}

function clearOldestToolResultsInSingleRound(messages: Message[]): Message[] | null {
  const ids: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const b of m.content) {
      if (b.type === "tool_use") ids.push(b.id);
    }
  }
  if (ids.length === 0) return null;
  const keep = new Set(ids.slice(-1));
  const clear = new Set(ids.filter((id) => !keep.has(id)));
  if (clear.size === 0) return null;
  let touched = false;
  const next = messages.map((m) => {
    if (m.role !== "user") return m;
    const content = m.content.map((b) => {
      if (b.type !== "tool_result" || !clear.has(b.tool_use_id)) return b;
      const text = typeof b.content === "string" ? b.content : "";
      if (text === MICRO_COMPACT_CLEARED_MESSAGE) return b;
      touched = true;
      return {
        type: "tool_result" as const,
        tool_use_id: b.tool_use_id,
        content: MICRO_COMPACT_CLEARED_MESSAGE,
        ...(b.is_error !== undefined ? { is_error: b.is_error } : {}),
      };
    });
    return { ...m, content };
  });
  return touched ? next : null;
}

function isContextOverflowError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return PTL_PATTERNS.some((p) => p.test(msg));
}

const IMAGE_PLACEHOLDER = "[image]";

/**
 * A conversation whose images are named but not sent, for a summary request that was
 * refused or failed with them. Images ride both loose in a message and inside tool
 * results (Read, screenshots, MCP).
 */
export function dropImageBlocksFromMessages(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m;
    let changed = false;
    const next = m.content.map((b): ContentBlock => {
      if (b.type === "image") {
        changed = true;
        return { type: "text", text: IMAGE_PLACEHOLDER };
      }
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        if (!b.content.some((inner) => inner.type === "image")) return b;
        changed = true;
        return {
          ...b,
          content: b.content.map((inner) =>
            inner.type === "image" ? { type: "text" as const, text: IMAGE_PLACEHOLDER } : inner,
          ),
        };
      }
      return b;
    });
    return changed ? { ...m, content: next } : m;
  });
}

const STREAM_RETRYABLE_PATTERNS = [
  /server had an error/i,
  /api_error/i,
  /HTTP 5\d\d/i,
  /overloaded/i,
  /service.unavailable/i,
];

function isRetryableStreamError(err: unknown): boolean {
  if (err instanceof CompactStreamError) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return STREAM_RETRYABLE_PATTERNS.some((p) => p.test(msg));
}
