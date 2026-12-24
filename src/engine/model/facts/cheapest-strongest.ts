import { availableModelsForProvider } from "@/engine/model/catalog.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

// Model-fact SoT leaf: the one model each provider names as its cheapest and as its
// strongest. A job that follows the session's provider runs on one of them; a
// provider with no entry runs such a job on the session's own model.

const CHEAPEST: Partial<Record<ProviderId, string>> = {
  anthropic: "claude-haiku-5-5",
  codex: "gpt-6-luna",
  xai: "grok-composer-2.5-fast",
  antigravity: "gemini-4-hydrogen-low",
  zai: "glm-5.3-flash",
  kimi: "kimi-for-coding-highspeed",
  minimax: "minimax-m3",
  deepseek: "deepseek-flash",
  "opencode-go": "hy4-flash",
};

const STRONGEST: Partial<Record<ProviderId, string>> = {
  anthropic: "claude-opus-5-6",
  codex: "gpt-6.2-astra",
  xai: "grok-4.7",
  antigravity: "gemini-4-carbon",
  zai: "glm-5.3",
  kimi: "k3",
  minimax: "minimax-m3.1-flash",
  deepseek: "deepseek-v4-pro",
  "opencode-go": "kimi-k3.1-pro",
};

const DYNAMIC_CHEAPEST: Partial<Record<ProviderId, readonly RegExp[]>> = {
  "google-cloud": [
    /^gemini-3\.5-flash$/i,
    /^gemini-3\.5-flash-lite$/i,
    /^gemini-3\.1-flash-lite$/i,
    /flash/i,
    /^gemini-4-hydrogen$/i,
    /claude-haiku/i,
  ],
  "aws-bedrock": [/amazon\.ergo/i, /claude-haiku-5-5/i, /claude-haiku/i],
};

const DYNAMIC_STRONGEST: Partial<Record<ProviderId, readonly RegExp[]>> = {
  "google-cloud": [
    /^gemini-4-neon$/i,
    /^gemini-4-carbon$/i,
    /claude-opus-5-6/i,
    /claude-opus-5-5/i,
    /claude-opus-4-6/i,
  ],
  "aws-bedrock": [/claude-opus-5-6/i, /claude-opus-5-5/i, /claude-opus-4-6/i, /claude-opus/i],
};

function pickCatalogModel(provider: ProviderId, patterns: readonly RegExp[]): string | undefined {
  const models = availableModelsForProvider(provider);
  for (const pattern of patterns) {
    const match = models.find((entry) => pattern.test(entry.id));
    if (match) return match.id;
  }
  return models[0]?.id;
}

export function cheapestModel(provider: ProviderId): string | undefined {
  const dynamic = DYNAMIC_CHEAPEST[provider];
  if (dynamic) return pickCatalogModel(provider, dynamic);
  return CHEAPEST[provider];
}

export function strongestModel(provider: ProviderId): string | undefined {
  const dynamic = DYNAMIC_STRONGEST[provider];
  if (dynamic) return pickCatalogModel(provider, dynamic);
  return STRONGEST[provider];
}

/**
 * The model that writes short text for a session (titles, memory lookups, goal
 * checks, completions): the cheapest of the session's provider, else the session's own.
 */
export function shortTextRoute(session: ProviderModelRoute): ProviderModelRoute {
  return { provider: session.provider, model: cheapestModel(session.provider) ?? session.model };
}
