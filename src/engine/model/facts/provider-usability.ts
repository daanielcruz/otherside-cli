import { type SessionSignInRef, sessionHasCredential } from "@/engine/accounts/session-sign-in.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  credentialsSnapshot,
  hasConfiguredProviderCredential,
} from "@/kernel/storage/credentials.ts";

/**
 * Live provider usability: the stored-credential snapshot joined with the
 * quota SoT's routeability verdict.
 */

let credentialsLoaderOverride: (() => CredentialsBundle | null) | null = null;

/**
 * Test-only hook so resolver unit tests can run hermetically without reading the
 * real ~/.otherside/credentials.json. Pass null to restore disk loading.
 */
export function setCredentialsLoaderForTests(
  loader: (() => CredentialsBundle | null) | null,
): void {
  credentialsLoaderOverride = loader;
}

export function loadCredentialsSync(): CredentialsBundle | null {
  if (credentialsLoaderOverride !== null) return credentialsLoaderOverride();
  return credentialsSnapshot();
}

export function hasSessionProviderCredential(
  creds: CredentialsBundle | null,
  provider: ProviderId,
  session?: SessionSignInRef | null,
): boolean {
  if (hasConfiguredProviderCredential(creds, provider)) return true;
  if (!session?.sessionId) return false;
  return sessionHasCredential(session, provider, () => false);
}

/**
 * Live usability: configured credentials + routeable per the quota SoT. There
 * is no active-provider exemption — an exhausted provider is unusable for
 * delegated work even when it is the main session's own provider
 * (`activeProvider` is retained for call compatibility only).
 */
function isProviderUsable(
  provider: ProviderId,
  creds: CredentialsBundle | null,
  activeProvider?: ProviderId,
  model?: string | null,
  session?: SessionSignInRef | null,
): boolean {
  if (!hasSessionProviderCredential(creds, provider, session)) return false;
  return providerRouteability(provider, activeProvider, model, session).usable;
}

/**
 * Live usability check that loads credentials internally — for callers (the
 * workflow bridge) that hold no CredentialsBundle. Every allocation re-checks
 * against the live quota SoT; a provider that recovered is usable immediately.
 */
export function isProviderUsableNow(
  provider: ProviderId,
  activeProvider?: ProviderId,
  model?: string | null,
  session?: SessionSignInRef | null,
): boolean {
  return isProviderUsable(provider, loadCredentialsSync(), activeProvider, model, session);
}

export interface ProviderUsabilityDetail {
  usable: boolean;
  credentialsConfigured: boolean;
  blockedReasons: string[];
  // True when quota observations (exhausted balance / 100% utilization) are
  // among the block causes — structured so launch refusals can name quota
  // exhaustion truthfully instead of parsing reason strings.
  quotaBlocked: boolean;
  /** Reset epoch of the blocking quota window when the SoT knows it. */
  quotaResetsAtEpochMs: number | null;
}

/**
 * Like isProviderUsableNow, but keeps "no credentials at all" and "credentials
 * present but blocked (cooldown / quota exhaustion)" distinguishable so callers
 * can report the real cause instead of a generic credentials error.
 */
export function providerUsabilityNow(
  provider: ProviderId,
  activeProvider?: ProviderId,
  model?: string | null,
  session?: SessionSignInRef | null,
): ProviderUsabilityDetail {
  const credentialsConfigured = hasSessionProviderCredential(
    loadCredentialsSync(),
    provider,
    session,
  );
  if (!credentialsConfigured) {
    return {
      usable: false,
      credentialsConfigured,
      blockedReasons: ["no configured credentials"],
      quotaBlocked: false,
      quotaResetsAtEpochMs: null,
    };
  }
  const routeability = providerRouteability(provider, activeProvider, model, session);
  return {
    usable: routeability.usable,
    credentialsConfigured,
    blockedReasons: routeability.blockedReasons,
    quotaBlocked: routeability.quotaBlocked,
    quotaResetsAtEpochMs: routeability.quotaBlocked
      ? (routeability.routing.state.resetsAtEpochMs ?? null)
      : null,
  };
}
