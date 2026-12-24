import { discoverAuthServer, discoveryStateFor } from "./discovery.ts";
import { describeMcpError } from "./errors.ts";
import { InvalidGrantError, refreshAccessToken } from "./token-endpoint.ts";
import {
  authorizationHeader,
  isExpired,
  loadOAuthRecord,
  mcpOAuthRecordKey,
  type OAuthDiscoveryState,
  patchOAuthRecord,
  saveOAuthToken,
  withOAuthRefreshLease,
} from "./token-store.ts";

export type CredentialResult =
  | { kind: "header"; value: string }
  | { kind: "none" }
  | { kind: "needs-auth"; reason: string };

const refreshLocks = new Map<string, Promise<CredentialResult>>();

export function tokenBoundToServer(serverName: string, serverUrl: string): boolean {
  return loadOAuthRecord(serverName, serverUrl).token !== undefined;
}

export async function resolveAuthHeader(options: {
  serverName: string;
  serverUrl: string;
}): Promise<CredentialResult> {
  const { serverName, serverUrl } = options;
  const record = loadOAuthRecord(serverName, serverUrl);
  const token = record.token;
  if (!token) return { kind: "none" };
  if (!isExpired(token)) return { kind: "header", value: authorizationHeader(token) };
  if (!token.refreshToken) {
    return { kind: "needs-auth", reason: "access token expired and no refresh token available" };
  }
  return refreshWithLock(serverName, serverUrl);
}

/**
 * A fresh credential for the server. Without `rejectedAuthorization` the token is
 * refreshed only once it has expired; with it, the refresh is forced while the stored
 * token is still the one the server just rejected, and skipped once it was replaced.
 */
export async function refreshWithLock(
  serverName: string,
  serverUrl?: string,
  rejectedAuthorization?: string,
): Promise<CredentialResult> {
  const key = `${mcpOAuthRecordKey(serverName, serverUrl)}\u0000${rejectedAuthorization ?? ""}`;
  const existing = refreshLocks.get(key);
  if (existing) return existing;
  const pending = performRefresh(serverName, serverUrl, rejectedAuthorization).finally(() =>
    refreshLocks.delete(key),
  );
  refreshLocks.set(key, pending);
  return pending;
}

/**
 * The read, the expiry decision, the refresh and the save happen under one lease
 * shared by every process using this store, reading the record only once it is held.
 */
async function performRefresh(
  serverName: string,
  serverUrl: string | undefined,
  rejectedAuthorization: string | undefined,
): Promise<CredentialResult> {
  try {
    return await withOAuthRefreshLease(serverName, serverUrl, () =>
      refreshHeldRecord(serverName, serverUrl, rejectedAuthorization),
    );
  } catch (e) {
    return { kind: "needs-auth", reason: describeMcpError(serverName, e) };
  }
}

async function refreshHeldRecord(
  serverName: string,
  serverUrl: string | undefined,
  rejectedAuthorization: string | undefined,
): Promise<CredentialResult> {
  const record = loadOAuthRecord(serverName, serverUrl);
  const token = record.token;
  if (!token) return { kind: "none" };
  const current = authorizationHeader(token);
  if (!isExpired(token) && current !== rejectedAuthorization) {
    return { kind: "header", value: current };
  }
  if (!token.refreshToken || !record.client) {
    return { kind: "needs-auth", reason: "missing refresh token or client registration" };
  }
  const discovery = await ensureDiscovery(serverName, record.discovery, serverUrl);
  if (!discovery) {
    return { kind: "needs-auth", reason: "could not resolve token endpoint for refresh" };
  }
  try {
    const resource = serverUrl ?? discovery.resource;
    const refreshed = await refreshAccessToken({
      tokenEndpoint: discovery.tokenEndpoint,
      client: record.client,
      refreshToken: token.refreshToken,
      ...(resource ? { resource } : {}),
      ...(token.scope ? { scope: token.scope } : {}),
    });
    await saveOAuthToken(serverName, refreshed, serverUrl);
    return { kind: "header", value: authorizationHeader(refreshed) };
  } catch (e) {
    if (e instanceof InvalidGrantError) {
      return { kind: "needs-auth", reason: "refresh token rejected — re-authentication required" };
    }
    return { kind: "needs-auth", reason: describeMcpError(serverName, e) };
  }
}

async function ensureDiscovery(
  serverName: string,
  cached: OAuthDiscoveryState | undefined,
  serverUrl?: string,
): Promise<OAuthDiscoveryState | null> {
  if (cached) return cached;
  const resource = serverUrl ?? loadOAuthRecord(serverName).discovery?.resource;
  if (!resource) return null;
  try {
    const metadata = await discoverAuthServer({ serverUrl: resource });
    const discovery = discoveryStateFor(metadata, resource);
    await patchOAuthRecord(serverName, { discovery }, serverUrl);
    return discovery;
  } catch {
    return null;
  }
}
