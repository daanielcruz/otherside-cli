import { postOAuthRequest } from "./discovery.ts";
import {
  clearOAuthRecord,
  loadOAuthRecord,
  type OAuthClientCredentials,
  type OAuthRecord,
} from "./token-store.ts";

const REVOCATION_TIMEOUT_MS = 10_000;

/**
 * Where a sign-out took effect: on the authorization server and here, here alone
 * because the server offers no revocation, or here alone because revoking failed.
 */
export type OAuthSignOut = "revoked" | "local" | "revocation-failed";

/**
 * Forgets a server's sign-in. Where its authorization server offers RFC 7009
 * revocation, the refresh token and then the access token are revoked there first,
 * best effort; the stored record is removed here whatever the server answered.
 */
export async function signOutOAuth(serverName: string, serverUrl: string): Promise<OAuthSignOut> {
  const outcome = await revokeRecord(loadOAuthRecord(serverName, serverUrl));
  await clearOAuthRecord(serverName, serverUrl);
  return outcome;
}

async function revokeRecord(record: OAuthRecord): Promise<OAuthSignOut> {
  const endpoint = record.discovery?.revocationEndpoint;
  const { token, client } = record;
  if (!endpoint || !token || !client) return "local";
  const revocations: [string, string][] = [
    ...(token.refreshToken ? [[token.refreshToken, "refresh_token"] as [string, string]] : []),
    [token.accessToken, "access_token"],
  ];
  let revokedAll = true;
  for (const [value, hint] of revocations) {
    revokedAll = (await revokeToken({ endpoint, client, value, hint })) && revokedAll;
  }
  return revokedAll ? "revoked" : "revocation-failed";
}

async function revokeToken(options: {
  endpoint: string;
  client: OAuthClientCredentials;
  value: string;
  hint: string;
}): Promise<boolean> {
  const { endpoint, client, value, hint } = options;
  const body = new URLSearchParams({
    token: value,
    token_type_hint: hint,
    client_id: client.clientId,
  });
  if (client.clientSecret) body.set("client_secret", client.clientSecret);
  try {
    const res = await postOAuthRequest({
      url: endpoint,
      role: "revocation endpoint",
      init: {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(REVOCATION_TIMEOUT_MS),
      },
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}
