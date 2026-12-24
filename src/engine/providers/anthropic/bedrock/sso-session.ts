import {
  type SessionSignIn,
  SessionSignInStop,
  signInKey,
} from "@/engine/accounts/session-sign-in.ts";
import {
  fetchRoleCredentials,
  IdentityCenterSessionEnded,
  type RoleCredentials,
  refreshAccessToken,
} from "@/engine/providers/anthropic/bedrock/identity-center.ts";
import type { AwsSigningCredentials } from "@/engine/providers/anthropic/bedrock/sigv4.ts";
import {
  type BedrockSsoCredential,
  isBedrockSsoCredential,
  loadAll,
  loadFor,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import { readExtraSignIn, replaceExtraSignInCredential } from "@/kernel/storage/extra-sign-ins.ts";

/** Access tokens and role credentials are renewed this long before they expire. */
export const SSO_RENEWAL_MARGIN_MS = 5 * 60 * 1000;

/** One renewal and one set of role credentials per sign-in at a time. */
const refreshInFlight = new Map<string, Promise<BedrockSsoCredential>>();
const cachedRoles = new Map<string, { key: string; credentials: RoleCredentials }>();
const rolesInFlight = new Map<string, { key: string; promise: Promise<RoleCredentials> }>();

async function storedSso(signIn: SessionSignIn): Promise<BedrockSsoCredential | null> {
  if (signIn.kind === "standard") {
    const stored = await loadFor("anthropicBedrock");
    return isBedrockSsoCredential(stored) ? stored : null;
  }
  const entry = readExtraSignIn(await loadAll(), "anthropic", signIn.entry.id);
  const credential = entry?.credential as BedrockSsoCredential | undefined;
  return entry?.kind === "bedrock" && isBedrockSsoCredential(credential) ? credential : null;
}

async function saveSso(
  signIn: SessionSignIn,
  observed: BedrockSsoCredential,
  next: BedrockSsoCredential,
): Promise<void> {
  if (signIn.kind === "standard") return saveFor("anthropicBedrock", next);
  await replaceExtraSignInCredential("anthropic", signIn.entry.id, (latest) => {
    const current = latest.credential as BedrockSsoCredential;
    return isBedrockSsoCredential(current) && sameSignIn(current, observed) ? next : current;
  });
}

function sameSignIn(a: BedrockSsoCredential, b: BedrockSsoCredential): boolean {
  return a.accessToken === b.accessToken && a.refreshToken === b.refreshToken;
}

function roleKey(credential: BedrockSsoCredential): string {
  return `${credential.startUrl}\0${credential.accountId}\0${credential.roleName}\0${credential.accessToken}`;
}

/**
 * Renews the access token with the refresh token. Concurrent callers share one
 * redemption; a token another process already renewed is adopted instead of
 * spending the refresh token again.
 */
function renewAccessToken(
  observed: BedrockSsoCredential,
  signIn: SessionSignIn,
): Promise<BedrockSsoCredential> {
  const key = signInKey(signIn);
  const renewal = refreshInFlight.get(key) ?? redeemRefreshToken(observed, signIn);
  refreshInFlight.set(key, renewal);
  return renewal;
}

async function redeemRefreshToken(
  observed: BedrockSsoCredential,
  signIn: SessionSignIn,
): Promise<BedrockSsoCredential> {
  try {
    const stored = await storedSso(signIn);
    if (!stored) {
      if (signIn.kind === "extra")
        throw new SessionSignInStop("gone", "anthropic", signIn.entry.id);
      throw new IdentityCenterSessionEnded("the sign-in was removed");
    }
    if (!sameSignIn(stored, observed)) return stored;
    if (stored.accessTokenExpiresAt - SSO_RENEWAL_MARGIN_MS > Date.now()) return stored;
    try {
      const tokens = await refreshAccessToken(stored);
      const refreshToken = tokens.refreshToken ?? stored.refreshToken;
      const next: BedrockSsoCredential = {
        ...stored,
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: tokens.accessTokenExpiresAt,
        ...(refreshToken ? { refreshToken } : {}),
      };
      await saveSso(signIn, stored, next);
      return next;
    } catch (error) {
      const reloaded = await storedSso(signIn);
      if (reloaded && !sameSignIn(reloaded, stored)) return reloaded;
      throw error;
    }
  } finally {
    refreshInFlight.delete(signInKey(signIn));
  }
}

/** The sign-in with an access token that is still good for longer than the renewal margin. */
export async function currentSsoSignIn(
  stored: BedrockSsoCredential,
  signIn: SessionSignIn,
): Promise<BedrockSsoCredential> {
  if (stored.accessTokenExpiresAt - SSO_RENEWAL_MARGIN_MS > Date.now()) return stored;
  return renewAccessToken(stored, signIn);
}

/**
 * Role credentials for the chosen account and role, held in memory only. One
 * fetch serves every concurrent request; they are fetched again shortly before
 * they expire or when the caller says the service refused them.
 */
export async function roleSigningCredentials(
  stored: BedrockSsoCredential,
  owner: SessionSignIn,
  options: { refetch?: boolean } = {},
): Promise<AwsSigningCredentials> {
  const signIn = await currentSsoSignIn(stored, owner);
  const slot = signInKey(owner);
  const key = roleKey(signIn);
  const cachedRole = cachedRoles.get(slot);
  const fresh =
    cachedRole?.key === key &&
    !options.refetch &&
    cachedRole.credentials.expiration - SSO_RENEWAL_MARGIN_MS > Date.now();
  if (!fresh) {
    let roleInFlight = rolesInFlight.get(slot);
    if (roleInFlight?.key !== key) {
      const promise = fetchRoleCredentials(signIn).finally(() => {
        if (rolesInFlight.get(slot)?.promise === promise) rolesInFlight.delete(slot);
      });
      roleInFlight = { key, promise };
      rolesInFlight.set(slot, roleInFlight);
    }
    cachedRoles.set(slot, { key, credentials: await roleInFlight.promise });
  }
  const role = (cachedRoles.get(slot) as { credentials: RoleCredentials }).credentials;
  return {
    accessKeyId: role.accessKeyId,
    secretAccessKey: role.secretAccessKey,
    sessionToken: role.sessionToken,
  };
}

export function forgetRoleCredentials(): void {
  cachedRoles.clear();
  rolesInFlight.clear();
}
