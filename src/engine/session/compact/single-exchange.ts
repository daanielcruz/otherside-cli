import type { Message } from "@/kernel/std/types/message.ts";
import { groupByApiRound } from "./grouping.ts";
import { estimateConversationTokens } from "./token-count.ts";

export function singleExchangeOverflow(messages: Message[], detail: string): string | null {
  if (groupByApiRound(messages).length >= 2) return null;
  const counts = /prompt is too long[^0-9]*(\d+)\s*tokens?\s*>\s*(\d+)/i.exec(detail);
  if (!counts)
    return "Prompt is too long · this conversation is a single exchange and cannot be compacted \u2014 the request size comes mostly from system prompt, tool definitions, or attachments.";
  const actual = Number(counts[1]);
  const limit = Number(counts[2]);
  const conversation = estimateConversationTokens(messages);
  if (conversation >= actual * 0.8)
    return `Prompt is too long · the request is ~${actual} tokens (limit ${limit}) and this conversation's own content is most of it. A single-exchange conversation cannot be compacted; start with less content (smaller files or pasted text).`;
  return `Prompt is too long · the request is ~${actual} tokens (limit ${limit}) but this conversation is only ~${conversation} tokens \u2014 the rest is system prompt, tool definitions, and attachment content. A single-exchange conversation cannot be compacted; reduce attached files/tools or start with less context.`;
}
