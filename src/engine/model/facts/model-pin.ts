import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import {
  CATALOG,
  findModel,
  type ModelEntry,
  parseModelId,
  providerOffersModel,
} from "@/engine/model/catalog.ts";
import { noteQuotaRefusal } from "@/engine/model/facts/launch-quota.ts";
import { providerUsabilityNow } from "@/engine/model/facts/provider-usability.ts";
import { formatResetTime } from "@/kernel/std/intl.ts";
import { capitalize } from "@/kernel/std/text/text.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface ModelPinResolution {
  provider: ProviderId;
  model: string;
}

export type ModelPinResult =
  | { ok: true; resolution: ModelPinResolution }
  | { ok: false; error: string; resolution?: ModelPinResolution };

/**
 * The refusal for a launch on a provider out of quota, naming the routes the
 * launching session may take instead; null when the provider can take it.
 */
export function exhaustedProviderLaunchError(
  provider: ProviderId,
  activeProvider: ProviderId | undefined,
  model: string,
  session?: SessionSignInRef & Pick<RequestContext, "multiProvider">,
): string | null {
  const usability = providerUsabilityNow(provider, activeProvider, model, session);
  if (!usability.quotaBlocked) return null;
  noteQuotaRefusal(provider, session);
  const routeHint =
    session?.multiProvider === true
      ? " Pin another provider/model or retry after the reset."
      : " Choose another model from the current provider or retry after the reset.";
  return `QuotaExhaustedError: provider "${provider}" has exhausted its quota/balance and cannot take this launch${quotaResetSuffix(usability.quotaResetsAtEpochMs)}.${routeHint} Details: ${usability.blockedReasons.join("; ")}.`;
}

function catalogMatch(pin: string, provider: ProviderId): ModelEntry | undefined {
  const match = findModel({ provider, model: pin });
  if (match) return match;
  const base = parseModelId(pin).base;
  // A versioned shorthand resolves only when it names exactly one catalog model.
  const suffixMatches = CATALOG().filter(
    (model) => model.provider === provider && model.id.endsWith(`-${base}`),
  );
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

function providersCarrying(pin: string): ProviderId[] {
  const base = parseModelId(pin).base;
  const catalog = CATALOG();
  const carriers = catalog
    .filter((m) => [pin, base].some((id) => m.id === id || m.aliases?.includes(id)))
    .map((m) => m.provider);
  return [...new Set(carriers)];
}

function providerModelIds(provider: ProviderId): string[] {
  return CATALOG()
    .filter((m) => m.provider === provider)
    .map((m) => m.id);
}

/**
 * Resolve an explicit cross-provider (provider, model) pin. A bare model string
 * stays a same-provider concern (the dispatcher's own override path); this
 * resolver exists for callers that name the provider explicitly, so identical
 * model ids carried by more than one provider never route silently.
 *
 * Eligibility comes straight from the live quota SoT — pinning the caller's
 * own session provider grants no exemption: an exhausted provider refuses the
 * launch before it starts, with the exhaustion (and reset time when known)
 * named in the error returned to the calling model.
 *
 * `session` is the request the pin is made from: what the pinned provider offers
 * and whether its quota refuses are judged by that session's own sign-in.
 */
export function resolveModelPin(
  rawProvider: string,
  pin: string,
  activeProvider?: ProviderId,
  session?: RequestContext,
): ModelPinResult {
  if (!isProviderId(rawProvider)) {
    return {
      ok: false,
      error: `InputValidationError: unknown provider "${rawProvider}".`,
    };
  }
  const provider = rawProvider;
  const entry = catalogMatch(pin, provider);
  if (!entry) {
    const carriers = providersCarrying(pin);
    const hint =
      carriers.length > 0
        ? ` It exists on provider(s): ${carriers.join(", ")}.`
        : ` Models on "${provider}": ${providerModelIds(provider).join(", ")}.`;
    return {
      ok: false,
      error: `InputValidationError: model "${pin}" is not available on provider "${provider}".${hint}`,
    };
  }
  if (!providerOffersModel(provider, entry.id, session ?? null)) {
    return {
      ok: false,
      error: `InputValidationError: model "${pin}" is not available on provider "${provider}": the sign-in in use does not offer it.`,
    };
  }
  const resolution = { provider, model: entry.id };
  const usability = providerUsabilityNow(provider, activeProvider, entry.id, session);
  if (!usability.usable) {
    if (!usability.credentialsConfigured) {
      return {
        ok: false,
        error: `InputValidationError: provider "${provider}" has no configured credentials. ${capitalize(signInGuidance(provider))} or set its API-key env var.`,
        resolution,
      };
    }
    const quotaError = exhaustedProviderLaunchError(provider, activeProvider, entry.id, session);
    if (quotaError !== null) {
      return { ok: false, error: quotaError, resolution };
    }
    return {
      ok: false,
      error: `InputValidationError: provider "${provider}" has credentials but is temporarily unavailable: ${usability.blockedReasons.join("; ")}.`,
      resolution,
    };
  }
  return { ok: true, resolution };
}

function quotaResetSuffix(resetsAtEpochMs: number | null): string {
  if (resetsAtEpochMs === null) return "";
  const text = formatResetTime(Math.floor(resetsAtEpochMs / 1000));
  return text === null ? "" : ` (resets ${text})`;
}
