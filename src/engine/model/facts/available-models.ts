import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { availableModelsForProvider } from "@/engine/model/catalog.ts";
import { baseModelId } from "@/engine/model/facts/base-model-id.ts";
import { isProviderUsableNow } from "@/engine/model/facts/provider-usability.ts";
import * as providers from "@/engine/providers/registry.ts";
import { EVERY_PROVIDER, type ModelListing } from "@/kernel/std/types/model-listing.ts";
import {
  PROVIDER_ID_VALUES,
  type ProviderId,
  type ProviderModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface AvailableProviderModels {
  provider: ProviderId;
  models: { id: string; display: string; onDemand?: boolean }[];
}

// The order providers are listed in across every provider: a provider takes the
// place of the first of these models it can serve now; usable providers with
// none of them follow in registry order.
const PROVIDER_ORDER_MODELS: readonly ProviderModelRoute[] = [
  { provider: "anthropic", model: "claude-opus-5-6" },
  { provider: "anthropic", model: "claude-opus-5-5" },
  { provider: "codex", model: "gpt-6.2-astra" },
  { provider: "antigravity", model: "gemini-4-carbon" },
  { provider: "xai", model: "grok-4.7" },
  { provider: "zai", model: "glm-5.3" },
  { provider: "kimi", model: "k3" },
  { provider: "opencode-go", model: "kimi-k3.1-pro" },
  { provider: "codex", model: "gpt-6-luna" },
  { provider: "antigravity", model: "gemini-4-hydrogen" },
  { provider: "deepseek", model: "deepseek-flash" },
  { provider: "xai", model: "grok-composer-2.5-fast" },
  { provider: "kimi", model: "kimi-for-coding" },
  { provider: "anthropic", model: "claude-haiku-5-5" },
  { provider: "antigravity", model: "gemini-4-hydrogen-low" },
  { provider: "zai", model: "glm-5.3-flash" },
  { provider: "minimax", model: "minimax-m3" },
  { provider: "kimi", model: "kimi-for-coding-highspeed" },
];

function servesNow(route: ProviderModelRoute, session?: SessionSignInRef | null): boolean {
  if (!isProviderUsableNow(route.provider, undefined, route.model, session)) return false;
  try {
    return providers.get(route.provider).modelAvailable(route.model, null);
  } catch {
    return false;
  }
}

function providerOrder(session?: SessionSignInRef | null): ProviderId[] {
  const order: ProviderId[] = [];
  for (const route of PROVIDER_ORDER_MODELS) {
    if (!order.includes(route.provider) && servesNow(route, session)) order.push(route.provider);
  }
  for (const provider of PROVIDER_ID_VALUES) {
    if (!order.includes(provider) && isProviderUsableNow(provider, undefined, undefined, session)) {
      order.push(provider);
    }
  }
  return order;
}

/**
 * Models usable for delegation, grouped by provider. With activeProvider, only
 * that provider is returned; otherwise every usable provider, in the order
 * above. Within a provider the full model catalog is listed in catalog
 * (strongest-first) order, deduped by base id. Models without remaining quota
 * (or credentials) are omitted.
 */
export function availableModelListing(
  activeProvider?: ProviderId,
  session?: SessionSignInRef | null,
): AvailableProviderModels[] {
  const order = activeProvider === undefined ? providerOrder(session) : [activeProvider];
  const groups: AvailableProviderModels[] = [];
  for (const provider of order) {
    const seenBase = new Set<string>();
    const models: AvailableProviderModels["models"] = [];
    for (const entry of availableModelsForProvider(provider)) {
      const base = baseModelId(entry.id);
      if (seenBase.has(base)) continue;
      if (!isProviderUsableNow(provider, activeProvider, entry.id, session)) continue;
      seenBase.add(base);
      models.push({
        id: entry.id,
        display: entry.displayName,
        ...(entry.onDemand === true ? { onDemand: true } : {}),
      });
    }
    if (models.length > 0) groups.push({ provider, models });
  }
  return groups;
}

/** The models a conversation on this route may hand work to now. */
export function delegationListing(
  ctx: SessionSignInRef & Pick<RequestContext, "provider">,
  multiProvider: boolean,
): ModelListing {
  const provider = multiProvider ? undefined : ctx.provider;
  return { scope: provider ?? EVERY_PROVIDER, providers: availableModelListing(provider, ctx) };
}
