import { chainedRequestId, signInAccount } from "@/engine/accounts/session-sign-in.ts";
import { anthropicSignInForQuestion } from "@/engine/providers/anthropic/request-sign-in.ts";
import { CACHE_CONTROL_1H, CACHE_CONTROL_1H_GLOBAL } from "@/engine/transport/cache/index.ts";
import type {
  ComposedHarness,
  MidSystemPromotion,
  SystemTextBlock,
} from "@/harness/composer/injections.ts";
import { stripSystemReminderWrapper } from "@/harness/composer/reminder-wrapper.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  type NoticeGroup,
  noticeSystemMessage,
  openingSystemMessage,
  splitAtNotices,
} from "./notice-placement.ts";
import { SYSTEM_OPENER, systemBillingHeader } from "./preamble.ts";

// User-context envelope wrapping structure.
// Wraps the WHOLE bundle ONCE; per-entry separator is a single '\n', and a
// blank line sets the closing note apart from the last entry.
const BUNDLE_OPEN = "<system-reminder>\n";
const BUNDLE_PREAMBLE = "As you answer the user's questions, you can use the following context:\n";
const BUNDLE_CLOSING_NOTE =
  "\n\notherside attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.\n";
const BUNDLE_CLOSE = "</system-reminder>";

// User-context content contains top-level headings (# otherside, # gitStatus). Inject it raw to avoid a redundant `# user-context` taxonomy header.
const USER_CONTEXT_BUNDLE_KEY = "user-context";

// The only Anthropic server tool-result block named in this client today.
const SERVER_TOOL_RESULT_TYPES = new Set(["web_search_tool_result"]);

function bundleEntryText(block: SystemTextBlock): string {
  const inner = stripSystemReminderWrapper(block.text);
  const key = block.bundleKey ?? "context";
  if (key === USER_CONTEXT_BUNDLE_KEY) return inner;
  return `# ${key}\n${inner}`;
}

function bundleUserPrependBlocks(blocks: SystemTextBlock[]): string | null {
  if (blocks.length === 0) return null;
  const body = blocks.map(bundleEntryText).join("\n");
  return BUNDLE_OPEN + BUNDLE_PREAMBLE + body + BUNDLE_CLOSING_NOTE + BUNDLE_CLOSE;
}

export function firstUserText(messages: Message[]): string {
  const firstUser = messages.find((m) => m.role === "user");
  const block = firstUser?.content.find((b) => b.type === "text");
  return block?.type === "text" ? block.text : "";
}

/** The harness system texts in send order: every static layer, then every dynamic one. */
export function phasedHarnessTexts(blocks: SystemTextBlock[]): {
  staticTexts: string[];
  dynamicTexts: string[];
} {
  const staticTexts: string[] = [];
  const dynamicTexts: string[] = [];
  for (const b of blocks) {
    if (b.phase === "dynamic") dynamicTexts.push(b.text);
    else staticTexts.push(b.text);
  }
  return { staticTexts, dynamicTexts };
}

// Static layers fold into one global-scope cache block; dynamic layers (env-info, bg-session, memory-guidance, injections) fold into a separate org-scope block. Empty buckets emit zero blocks, and order is preserved within each bucket. The server reads system blocks as one run of text, so the dynamic block opens with a line break or its first sentence lands on the static block's last one.
function consolidateHarnessBlocks(blocks: SystemTextBlock[]): ContentBlock[] {
  const { staticTexts, dynamicTexts } = phasedHarnessTexts(blocks);
  const out: ContentBlock[] = [];
  const staticJoined = staticTexts.join("\n\n");
  if (staticJoined) {
    out.push({ type: "text", text: staticJoined, cache_control: CACHE_CONTROL_1H_GLOBAL });
  }
  const dynamicJoined = dynamicTexts.join("\n\n");
  if (dynamicJoined) {
    const text = staticJoined ? `\n${dynamicJoined}` : dynamicJoined;
    out.push({ type: "text", text, cache_control: CACHE_CONTROL_1H });
  }
  return out;
}

/** The system prompt a Claude route opens every request with. */
export type ClaudeSystemLayout = (
  harness: ComposedHarness,
  messages: Message[],
  ctx: RequestContext | null,
) => ContentBlock[];

/**
 * The main conversation's requests carry their prompt position. Requests the
 * client makes on its own behalf (a title, a side question) do not.
 */
function mainConversationPosition(ctx: RequestContext | null): PromptPosition | undefined {
  if (ctx === null || ctx.agentic === false || ctx.cacheRole !== undefined) return undefined;
  return ctx.promptPosition;
}

function anthropicSystemLayout(
  harness: ComposedHarness,
  messages: Message[],
  ctx: RequestContext | null,
): ContentBlock[] {
  const signIn = anthropicSignInForQuestion(ctx);
  const account = signIn === null ? "" : signInAccount("anthropic", signIn);
  return [
    {
      type: "text",
      text: systemBillingHeader(
        signIn,
        firstUserText(messages),
        chainedRequestId(messages, account),
        mainConversationPosition(ctx),
      ),
    },
    { type: "text", text: SYSTEM_OPENER.trim() },
    ...consolidateHarnessBlocks(harness.systemBlocks),
  ];
}

export function composeAnthropicMessages(
  harness: ComposedHarness,
  messages: Message[],
  ctx: RequestContext | null,
): Message[] {
  return composeClaudeMessages(harness, messages, anthropicSystemLayout, ctx);
}

export function composeClaudeMessages(
  harness: ComposedHarness,
  messages: Message[],
  systemLayout: ClaudeSystemLayout,
  ctx: RequestContext | null,
): Message[] {
  const out: Message[] = [{ role: "system", content: systemLayout(harness, messages, ctx) }];
  // Short-circuit on ORIGINAL userPrepend length so an all-stripped-to-empty
  // bundle still skips prepend logic correctly (per design risk: empty-bundle
  // short-circuit must track input, not output).
  let prependedFirstUser = harness.userPrepend.length === 0;
  const standaloneBlocks = harness.userPrepend.filter((b) => b.standalone);
  const bundledBlocks = harness.userPrepend.filter((b) => !b.standalone);
  const userPrependBundle = bundleUserPrependBlocks(bundledBlocks);
  // The promoted harness reminders travel as ONE system message after the
  // first user turn; the composer already resolved the wrapper per model.
  // Availability notices leave their user turn for a system message where they
  // stand; the first turn's notices join that opening message.
  const promotion = harness.midSystemPromotion;
  const midBlocks = harness.midSystemBlocks ?? [];
  // The opening system message waits for the first user turn and gathers the
  // notices that turn carries; it goes out before anything that follows.
  let openingPending = midBlocks.length > 0;
  let firstUserSeen = false;
  const openingGroups: NoticeGroup[] = [];
  const flushOpening = (): void => {
    if (!openingPending) return;
    openingPending = false;
    const opening = openingSystemMessage(openingGroups, midBlocks, promotion);
    if (opening) out.push(opening);
  };
  for (const msg of messages) {
    if (firstUserSeen && msg.role !== "user") flushOpening();
    for (const piece of splitAtNotices(msg, promotion)) {
      if (piece.kind === "notices") {
        const groups = piece.groups.map((group) => group.map(dropTextCacheControl));
        if (openingPending) openingGroups.push(...groups);
        else pushSystemBlocks(out, noticeSystemMessage(groups, promotion));
        if (msg.role === "user") firstUserSeen = true;
        continue;
      }
      if (openingPending && firstUserSeen && msg.role === "user") flushOpening();
      const body: Message = { ...msg, content: piece.content };
      // The API only accepts a mid-conversation system message after a user or
      // an assistant ending in a server tool result. Inspect `out`, rather than
      // the source history, so earlier transformations determine the position.
      const promoted = promoteReminderMessage(body, promotion, out[out.length - 1]);
      if (promoted) out.push(promoted);
      else if (!prependedFirstUser && msg.role === "user") {
        out.push(withUserPrepend(stripUserCacheControl(body), standaloneBlocks, userPrependBundle));
        prependedFirstUser = true;
      } else out.push(stripUserCacheControl(body));
      if (msg.role === "user") firstUserSeen = true;
    }
  }
  flushOpening();
  // The trailing breakpoint lands on whatever conversation message is last —
  // on the opening request that is the promoted system message.
  applyTrailingConversationCacheControl(out, "1h");
  return out;
}

// A round's reminders read as one system message: notices that follow a
// promoted reminder join it as blocks of their own, after what it already says.
function pushSystemBlocks(out: Message[], message: Message): void {
  const previous = out.at(-1);
  // The first message is the system prompt itself, never a reminder to join.
  if (previous?.role !== "system" || out.length === 1) {
    out.push(message);
    return;
  }
  out[out.length - 1] = { ...previous, content: [...previous.content, ...message.content] };
}

// The harness's user-context blocks open the first user turn, after any tool
// results it answers.
function withUserPrepend(
  message: Message,
  standaloneBlocks: readonly SystemTextBlock[],
  userPrependBundle: string | null,
): Message {
  const prependBlocks: ContentBlock[] = standaloneBlocks.map((block) => ({
    type: "text",
    text: `<system-reminder>\n${stripSystemReminderWrapper(block.text)}\n</system-reminder>`,
  }));
  if (userPrependBundle) prependBlocks.push({ type: "text", text: userPrependBundle });
  let insertAt = 0;
  while (insertAt < message.content.length && message.content[insertAt]?.type === "tool_result") {
    insertAt++;
  }
  const head = message.content.slice(0, insertAt);
  const tail = message.content.slice(insertAt);
  return { ...message, content: [...head, ...prependBlocks, ...tail] };
}

// A text-only user message carrying a harness reminder marker can become a
// mid-conversation system message in place. The unwrap set drops the reminder
// envelope, but promotion is valid only at an API-accepted final position.
function promoteReminderMessage(
  msg: Message,
  promotion: MidSystemPromotion,
  previous: Message | undefined,
): Message | null {
  if (
    promotion === "off" ||
    msg.role !== "user" ||
    msg.content.length === 0 ||
    !canPrecedeMidConversationSystem(previous)
  ) {
    return null;
  }
  const textBlocks: Extract<ContentBlock, { type: "text" }>[] = [];
  for (const block of msg.content) {
    if (block.type !== "text") return null;
    textBlocks.push(block);
  }
  if (!textBlocks.some((block) => block.reminder_type !== undefined)) return null;
  const text = textBlocks
    .map((block) =>
      promotion === "unwrapped" ? stripSystemReminderWrapper(block.text) : block.text,
    )
    .join("\n\n");
  return { role: "system", content: [{ type: "text", text }] };
}

export function canPrecedeMidConversationSystem(
  message: { role: string; content: readonly { type: string }[] } | undefined,
): boolean {
  if (!message) return false;
  if (message.role === "user") return true;
  if (message.role !== "assistant") return false;
  const last = message.content[message.content.length - 1];
  return last !== undefined && SERVER_TOOL_RESULT_TYPES.has(last.type);
}

function dropTextCacheControl(
  block: Extract<ContentBlock, { type: "text" }>,
): Extract<ContentBlock, { type: "text" }> {
  const { cache_control: _cacheControl, ...rest } = block;
  return rest;
}

function dropCacheControl(b: ContentBlock): ContentBlock {
  if (b.type === "text") return { type: "text", text: b.text };
  if (b.type === "tool_result")
    return {
      type: "tool_result",
      tool_use_id: b.tool_use_id,
      content: b.content,
      ...(b.is_error !== undefined ? { is_error: b.is_error } : {}),
    };
  return b;
}

function stripUserCacheControl(msg: Message): Message {
  if (msg.role !== "user") return msg;
  return { ...msg, content: msg.content.map(dropCacheControl) };
}

function withCacheControl(block: ContentBlock, ttl: "1h" | "5m"): ContentBlock {
  const cc = { type: "ephemeral" as const, ttl };
  if (block.type === "text") return { ...block, cache_control: cc };
  if (block.type === "tool_result") return { ...block, cache_control: cc };
  return block;
}

// User and promoted system messages both carry the trailing breakpoint;
// assistant tails never do.
function applyTrailingConversationCacheControl(messages: Message[], ttl: "1h" | "5m" = "1h"): void {
  const last = messages[messages.length - 1];
  if (!last || (last.role !== "user" && last.role !== "system")) return;
  const idx = last.content.length - 1;
  const block = last.content[idx];
  if (!block) return;
  last.content[idx] = withCacheControl(block, ttl);
}

export function applyTrailingCacheControl(messages: Message[]): Message[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  // User and promoted system tails both carry the breakpoint; assistant never.
  if (!last || (last.role !== "user" && last.role !== "system")) return messages;
  const idx = last.content.length - 1;
  const block = last.content[idx];
  if (!block) return messages;
  const out = [...messages];
  const lastContent = [...last.content];
  lastContent[idx] = withCacheControl(block, "1h");
  out[out.length - 1] = { ...last, content: lastContent };
  return out;
}
