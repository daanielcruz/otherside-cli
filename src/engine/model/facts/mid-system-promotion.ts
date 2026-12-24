import { parseModelId } from "@/engine/model/catalog.ts";
import {
  modelAcceptsSystemTurns,
  modelSupportsMidConversationSystem,
} from "@/engine/model/facts/model-family.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import type { MidSystemPromotion } from "@/harness/composer/injections.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

/**
 * How reminders travel for a route. A Claude model that accepts system turns
 * inside the conversation gets reminders as system messages; one the API
 * rejects them for keeps reminders in user blocks.
 */
export function midSystemPromotionFor(route: {
  provider: ProviderId;
  model: string;
}): MidSystemPromotion {
  if (!isClaudeMessagesRoute(route.provider)) return "off";
  const base = parseModelId(route.model).base;
  if (!modelAcceptsSystemTurns(base)) return "off";
  return modelSupportsMidConversationSystem(base) ? "unwrapped" : "wrapped";
}
