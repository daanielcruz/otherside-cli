import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock, withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { credentialsPath } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export interface OAuthToken {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
  scope?: string;
  obtainedAt: number;
}

export interface OAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
}

export interface OAuthDiscoveryState {
  tokenEndpoint: string;
  authorizationEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  resource?: string;
}

export interface OAuthRecord {
  token?: OAuthToken;
  client?: OAuthClientCredentials;
  discovery?: OAuthDiscoveryState;
}

const FILE_MODE = 0o600;
const TOKEN_REFRESH_SKEW_MS = 60_000;
/**
 * A refresh holds its lease through discovery and the token endpoint, each allowed
 * 15 seconds per request; the holder's heartbeat keeps the lease fresh meanwhile, so
 * only a holder that stopped running is ever treated as stale.
 */
const REFRESH_LEASE_STALE_MS = 60_000;
const REFRESH_LEASE_WAIT_MS = 90_000;

function canonicalMcpOAuthEndpoint(serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    url.hash = "";
    return url.toString();
  } catch {
    throw new Error("Invalid MCP OAuth endpoint");
  }
}

function endpointKeyPrefix(serverName: string): string {
  return `mcp-endpoint:${encodeURIComponent(serverName)}:`;
}

export function mcpOAuthRecordKey(serverName: string, serverUrl?: string): string {
  if (serverUrl === undefined) return `mcp:${serverName}`;
  const digest = createHash("sha256").update(canonicalMcpOAuthEndpoint(serverUrl)).digest("hex");
  return `${endpointKeyPrefix(serverName)}${digest}`;
}

export function sameOAuthEndpoint(first: string, second: string): boolean {
  try {
    return canonicalMcpOAuthEndpoint(first) === canonicalMcpOAuthEndpoint(second);
  } catch {
    return false;
  }
}

function legacyRecordMatches(record: OAuthRecord, serverUrl: string): boolean {
  const resource = record.discovery?.resource;
  return resource !== undefined && sameOAuthEndpoint(resource, serverUrl);
}

function readCredentialRecords(): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(credentialsPath(), "utf8");
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return {};
    throw new Error("Unable to read MCP credential storage");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Invalid MCP credential storage");
  }
  if (!isRecord(raw)) throw new Error("Invalid MCP credential storage");
  return raw;
}

function readAll(): Record<string, unknown> {
  try {
    return readCredentialRecords();
  } catch {
    return {};
  }
}

function mutateRecords(mutate: (all: Record<string, unknown>) => void): void {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true });
  withFileLockSync(path, () => {
    const all = readCredentialRecords();
    mutate(all);
    atomicWriteFileSync(path, `${JSON.stringify(all, null, 2)}\n`, FILE_MODE);
  });
}

/**
 * Runs one refresh of a record while no other process sharing this store can refresh
 * it, so a rotating refresh token is spent once. `refresh` must re-read the record:
 * another process may have refreshed it while this one waited.
 */
export async function withOAuthRefreshLease<T>(
  serverName: string,
  serverUrl: string | undefined,
  refresh: () => Promise<T>,
): Promise<T> {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true });
  const digest = createHash("sha256")
    .update(mcpOAuthRecordKey(serverName, serverUrl))
    .digest("hex");
  return withFileLock(`${path}.refresh-${digest}`, refresh, {
    staleAfterMs: REFRESH_LEASE_STALE_MS,
    maxWaitMs: REFRESH_LEASE_WAIT_MS,
  });
}

export async function clearOAuthRecord(serverName: string, serverUrl?: string): Promise<void> {
  const key = mcpOAuthRecordKey(serverName, serverUrl);
  mutateRecords((all) => {
    delete all[key];
    if (serverUrl === undefined) return;
    const legacyKey = mcpOAuthRecordKey(serverName);
    if (legacyRecordMatches(parseRecord(all[legacyKey]), serverUrl)) delete all[legacyKey];
  });
}

function parseToken(value: unknown): OAuthToken | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const accessToken = typeof obj.accessToken === "string" ? obj.accessToken : null;
  if (!accessToken) return null;
  return {
    accessToken,
    tokenType: typeof obj.tokenType === "string" ? obj.tokenType : "Bearer",
    obtainedAt: typeof obj.obtainedAt === "number" ? obj.obtainedAt : 0,
    ...(typeof obj.refreshToken === "string" ? { refreshToken: obj.refreshToken } : {}),
    ...(typeof obj.expiresAt === "number" ? { expiresAt: obj.expiresAt } : {}),
    ...(typeof obj.scope === "string" ? { scope: obj.scope } : {}),
  };
}

function parseClient(value: unknown): OAuthClientCredentials | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const clientId = typeof obj.clientId === "string" ? obj.clientId : null;
  if (!clientId) return null;
  return {
    clientId,
    ...(typeof obj.clientSecret === "string" ? { clientSecret: obj.clientSecret } : {}),
  };
}

function parseDiscovery(value: unknown): OAuthDiscoveryState | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const tokenEndpoint = typeof obj.tokenEndpoint === "string" ? obj.tokenEndpoint : null;
  const authorizationEndpoint =
    typeof obj.authorizationEndpoint === "string" ? obj.authorizationEndpoint : null;
  if (!tokenEndpoint || !authorizationEndpoint) return null;
  return {
    tokenEndpoint,
    authorizationEndpoint,
    ...(typeof obj.registrationEndpoint === "string"
      ? { registrationEndpoint: obj.registrationEndpoint }
      : {}),
    ...(typeof obj.revocationEndpoint === "string"
      ? { revocationEndpoint: obj.revocationEndpoint }
      : {}),
    ...(typeof obj.resource === "string" ? { resource: obj.resource } : {}),
  };
}

function parseRecord(value: unknown): OAuthRecord {
  if (!isRecord(value)) return {};
  const obj = value as Record<string, unknown>;
  if ("accessToken" in obj) {
    const token = parseToken(obj);
    return token ? { token } : {};
  }
  const token = parseToken(obj.token);
  const client = parseClient(obj.client);
  const discovery = parseDiscovery(obj.discovery);
  return {
    ...(token ? { token } : {}),
    ...(client ? { client } : {}),
    ...(discovery ? { discovery } : {}),
  };
}

function recordFrom(
  all: Record<string, unknown>,
  serverName: string,
  serverUrl?: string,
): OAuthRecord {
  const key = mcpOAuthRecordKey(serverName, serverUrl);
  if (Object.hasOwn(all, key)) return parseRecord(all[key]);
  if (serverUrl === undefined) return {};
  const legacy = parseRecord(all[mcpOAuthRecordKey(serverName)]);
  return legacyRecordMatches(legacy, serverUrl) ? legacy : {};
}

export function loadOAuthRecord(serverName: string, serverUrl?: string): OAuthRecord {
  return recordFrom(readAll(), serverName, serverUrl);
}

/** Credential records owned by this server name, including endpoint-specific records. */
export function recordsForServer(serverName: string): OAuthRecord[] {
  const legacyKey = mcpOAuthRecordKey(serverName);
  const prefix = endpointKeyPrefix(serverName);
  return Object.entries(readAll())
    .filter(([key]) => key === legacyKey || key.startsWith(prefix))
    .map(([, value]) => parseRecord(value));
}

export async function patchOAuthRecord(
  serverName: string,
  patch: Partial<OAuthRecord>,
  serverUrl?: string,
): Promise<void> {
  const key = mcpOAuthRecordKey(serverName, serverUrl);
  mutateRecords((all) => {
    const current = recordFrom(all, serverName, serverUrl);
    all[key] = { ...current, ...patch };
    if (serverUrl === undefined) return;
    const legacyKey = mcpOAuthRecordKey(serverName);
    if (legacyRecordMatches(parseRecord(all[legacyKey]), serverUrl)) delete all[legacyKey];
  });
}

export async function saveOAuthToken(
  serverName: string,
  token: OAuthToken,
  serverUrl?: string,
): Promise<void> {
  await patchOAuthRecord(serverName, { token }, serverUrl);
}

export function loadOAuthToken(serverName: string, serverUrl?: string): OAuthToken | null {
  return loadOAuthRecord(serverName, serverUrl).token ?? null;
}

export function isExpired(token: OAuthToken, nowMs: number = Date.now()): boolean {
  if (!token.expiresAt) return false;
  return nowMs >= token.expiresAt - TOKEN_REFRESH_SKEW_MS;
}

export function authorizationHeader(token: OAuthToken): string {
  return `${token.tokenType || "Bearer"} ${token.accessToken}`;
}
