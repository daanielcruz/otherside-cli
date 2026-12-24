import { parseModelId } from "@/engine/model/catalog.ts";
import { modelIsToldOfSystemTurns } from "@/engine/model/facts/model-family.ts";
import { isLeanModel } from "@/engine/model/facts/prompt-sections.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import { isEnvDefinedFalsy, isEnvTruthy } from "@/kernel/std/proc/env.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

const EAP_SUFFIX = /-eap($|\[)/i;

export function isLeanPromptForModel(provider: ProviderId, model: string | undefined): boolean {
  if (!model) return false;
  const env = process.env.OTHERSIDE_SIMPLE_SYSTEM_PROMPT;
  if (isEnvTruthy(env)) return true;
  if (isEnvDefinedFalsy(env)) return false;
  if (EAP_SUFFIX.test(model)) return true;
  return isLeanModel(provider, model);
}

/**
 * Whether the prompt and the tool descriptions call the harness's channel
 * mid-conversation system turns rather than `<system-reminder>` tags.
 */
export function isToldOfSystemTurns(provider: ProviderId, model: string | undefined): boolean {
  if (!model || !isClaudeMessagesRoute(provider)) return false;
  return modelIsToldOfSystemTurns(parseModelId(model).base);
}
