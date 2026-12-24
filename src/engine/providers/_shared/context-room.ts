import {
  countTokensWithEstimates,
  estimateTokensFromChars,
  hasAuthoritativeUsage,
} from "@/engine/session/compact/token-count.ts";
import type { Message } from "@/kernel/std/types/message.ts";

export interface ContextRoomInput {
  contextWindow: number;
  messages: readonly Message[];
  tools: readonly unknown[];
}

/**
 * Tokens the context window still has for a reply once the prompt is in it:
 * the last reported usage plus estimates for what followed it, or an estimate
 * of the whole conversation when nothing was reported yet. Reported usage
 * already counts the tool declarations it was measured with, so they are only
 * estimated on top of an estimate. The result is negative when the prompt
 * alone exceeds the window.
 */
export function remainingContextTokens({
  contextWindow,
  messages,
  tools,
}: ContextRoomInput): number {
  const conversationTokens = countTokensWithEstimates(messages, undefined);
  const declarationTokens =
    tools.length === 0 || hasAuthoritativeUsage(messages, undefined)
      ? 0
      : estimateTokensFromChars(JSON.stringify(tools));
  return contextWindow - conversationTokens - declarationTokens;
}
