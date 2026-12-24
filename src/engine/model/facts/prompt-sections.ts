import { baseModelId } from "@/engine/model/facts/base-model-id.ts";
import type { ModelPromptSection } from "@/harness/composer/injections.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

const LEAN_PROMPT_MODELS: readonly ProviderModelRoute[] = [
  { provider: "anthropic", model: "claude-opus-5-6" },
  { provider: "anthropic", model: "claude-opus-5-5" },
  { provider: "anthropic", model: "claude-sonnet-5-6" },
  { provider: "anthropic", model: "claude-sonnet-5-5" },
  { provider: "anthropic", model: "claude-haiku-5-5" },
  { provider: "anthropic", model: "claude-opus-4-8" },
  { provider: "anthropic", model: "claude-fable-5-2" },
  { provider: "anthropic", model: "claude-mythos-5-2" },
];

// Models whose Agent tool opens its "When to use" with what a delegated agent
// costs before when to reach for one.
const DELEGATION_COST_FIRST_MODELS: readonly ProviderModelRoute[] = [
  { provider: "anthropic", model: "claude-sonnet-5-6" },
  { provider: "anthropic", model: "claude-sonnet-5-5" },
  { provider: "anthropic", model: "claude-haiku-5-5" },
];

function listsModel(list: readonly ProviderModelRoute[], provider: ProviderId, model: string) {
  return list.some((m) => m.provider === provider && m.model === baseModelId(model));
}

/** Whether this model receives the lean system prompt and tool descriptions. */
export function isLeanModel(provider: ProviderId, model: string): boolean {
  return listsModel(LEAN_PROMPT_MODELS, provider, model);
}

export function weighsDelegationCostFirst(provider: ProviderId, model: string): boolean {
  return listsModel(DELEGATION_COST_FIRST_MODELS, provider, model);
}

// Models whose lean prompt leaves out the line asking to confirm hard-to-reverse actions.
const WITHOUT_CONFIRM_FIRST: ReadonlySet<string> = new Set([
  "claude-opus-5-6",
  "claude-sonnet-5-6",
]);

export function modelConfirmsRiskyActions(model: string): boolean {
  return !WITHOUT_CONFIRM_FIRST.has(baseModelId(model));
}

const LEAN_PROMPT_SECTIONS: Readonly<Record<string, readonly ModelPromptSection[]>> = {
  "claude-opus-5-6": ["release-5-6-training", "people-in-images"],
  "claude-sonnet-5-6": [
    "release-5-6-training",
    "original-works",
    "people-in-images",
    "legitimate-requests",
  ],
  "claude-opus-5-5": ["original-games"],
  "claude-fable-5-2": [
    "fable-5-2-identity",
    "mythos-class-5-2-training",
    "original-games",
    "finishing-work",
    "memory-notes",
  ],
  // The identity text names Fable, so Mythos takes the release's sections without it.
  "claude-mythos-5-2": [
    "mythos-class-5-2-training",
    "original-games",
    "finishing-work",
    "memory-notes",
  ],
};

const FULL_PROMPT_SECTIONS: Readonly<Record<string, readonly ModelPromptSection[]>> = {};

/** The sections of the system prompt this model receives beyond the shared ones. */
export function modelPromptSections(model: string, lean: boolean): readonly ModelPromptSection[] {
  const sections = lean ? LEAN_PROMPT_SECTIONS : FULL_PROMPT_SECTIONS;
  return sections[baseModelId(model)] ?? [];
}
