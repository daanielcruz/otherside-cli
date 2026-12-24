import type { McpAuthChallenge } from "@/kernel/mcp/protocol/types.ts";
import {
  fetchFollowingRedirects,
  type RedirectDecision,
  type RedirectRule,
} from "@/kernel/std/fetch-redirects.ts";
import type { OAuthDiscoveryState } from "./token-store.ts";

const METADATA_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

export interface AuthServerMetadata {
  /** The issuer identifier the metadata was fetched for and confirmed to name. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** RFC 7009: where a token this server issued can be revoked. */
  revocationEndpoint?: string;
  codeChallengeMethods?: string[];
  /** The server accepts a client_id that is the URL of a client metadata document. */
  clientIdMetadataDocumentSupported?: boolean;
  /** The server promises an `iss` parameter on every authorization response. */
  authorizationResponseIssParameterSupported?: boolean;
}

type MetadataReading =
  | { kind: "accepted"; metadata: AuthServerMetadata }
  | { kind: "rejected"; reason: string };

export interface WwwAuthenticateChallenge extends McpAuthChallenge {
  scheme: string;
  /** The challenge's error code, kept only when it is a well-formed OAuth error token. */
  error: string | null;
}

/** RFC 6749 error codes: printable ASCII without quote or backslash, bounded here. */
const OAUTH_ERROR_CODE = /^[\x20-\x21\x23-\x5b\x5d-\x7e]{1,64}$/;

export function oauthErrorCode(value: unknown): string | null {
  return typeof value === "string" && OAUTH_ERROR_CODE.test(value) ? value : null;
}

export function parseWwwAuthenticate(header: string | null): WwwAuthenticateChallenge | null {
  if (!header) return null;
  const trimmed = header.trim();
  const schemeMatch = /^([A-Za-z]+)\b/.exec(trimmed);
  const scheme = schemeMatch ? (schemeMatch[1] ?? "Bearer") : "Bearer";
  return {
    scheme,
    scope: extractParam(trimmed, "scope"),
    resourceMetadataUrl: extractParam(trimmed, "resource_metadata"),
    error: oauthErrorCode(extractParam(trimmed, "error")),
  };
}

function extractParam(header: string, key: string): string | null {
  const quoted = new RegExp(`${key}\\s*=\\s*"([^"]*)"`, "i").exec(header);
  if (quoted) return quoted[1] ?? null;
  const bare = new RegExp(`${key}\\s*=\\s*([^,\\s]+)`, "i").exec(header);
  return bare ? (bare[1] ?? null) : null;
}

/**
 * The one policy for every URL the sign-in fetches or opens: https, or plain http only
 * on a literal loopback host, never with credentials or a fragment in it.
 */
export function oauthUrlProblem(value: string): string | null {
  if (value.includes("#")) return "it has a fragment";
  const url = URL.parse(value);
  if (!url) return "it is not a URL";
  if (url.username || url.password) return "it carries credentials";
  if (url.protocol === "https:") return null;
  if (url.protocol !== "http:") return `the ${url.protocol} scheme is not allowed`;
  return LOOPBACK_HOSTS.has(url.hostname) ? null : "plain http is allowed only on a loopback host";
}

export function requireOAuthUrl(value: string, role: string): void {
  const problem = oauthUrlProblem(value);
  if (problem) throw new Error(`the ${role} is not allowed: ${problem}`);
}

/** Metadata may move to another URL the policy allows, never from https down to http. */
function metadataRedirectRule(from: URL, to: URL): RedirectDecision {
  if (oauthUrlProblem(to.href) !== null) return "refuse";
  return from.protocol === "https:" && to.protocol !== "https:" ? "refuse" : "follow";
}

/** A request carrying a code, a token or a client secret is repeated only on its own origin. */
const secretRedirectRule: RedirectRule = (from, to) =>
  from.origin === to.origin ? "follow" : "refuse";

/** A POST to an OAuth endpoint the policy allows, whose redirects never carry its secrets away. */
export async function postOAuthRequest(options: {
  url: string;
  role: string;
  init: RequestInit;
}): Promise<Response> {
  requireOAuthUrl(options.url, options.role);
  return fetchFollowingRedirects({
    fetchImpl: (input, init) => fetch(input, init),
    url: options.url,
    init: { ...options.init, method: "POST" },
    rule: secretRedirectRule,
  });
}

async function fetchJson(url: string): Promise<Record<string, unknown> | null> {
  if (oauthUrlProblem(url) !== null) return null;
  try {
    const res = await fetchFollowingRedirects({
      fetchImpl: (input, init) => fetch(input, init),
      url,
      init: {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
      },
      rule: metadataRedirectRule,
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Metadata counts only when it names, exactly, the issuer whose well-known URL it was
 * fetched from; a document naming another server is never used.
 */
function readAuthServerMetadata(body: Record<string, unknown>, issuer: string): MetadataReading {
  if (typeof body.issuer !== "string") return { kind: "rejected", reason: "it names no issuer" };
  if (body.issuer !== issuer) {
    return { kind: "rejected", reason: `its issuer is not ${issuer}` };
  }
  const authorization =
    typeof body.authorization_endpoint === "string" ? body.authorization_endpoint : null;
  const token = typeof body.token_endpoint === "string" ? body.token_endpoint : null;
  if (!authorization || !token) {
    return { kind: "rejected", reason: "it lacks an authorization or token endpoint" };
  }
  const registration =
    typeof body.registration_endpoint === "string" ? body.registration_endpoint : undefined;
  const revocation =
    typeof body.revocation_endpoint === "string" ? body.revocation_endpoint : undefined;
  const endpoints: [string, string | undefined][] = [
    ["authorization endpoint", authorization],
    ["token endpoint", token],
    ["registration endpoint", registration],
    ["revocation endpoint", revocation],
  ];
  for (const [role, endpoint] of endpoints) {
    const problem = endpoint === undefined ? null : oauthUrlProblem(endpoint);
    if (problem) return { kind: "rejected", reason: `its ${role} is not allowed: ${problem}` };
  }
  const methods =
    Array.isArray(body.code_challenge_methods_supported) &&
    body.code_challenge_methods_supported.every((m) => typeof m === "string")
      ? (body.code_challenge_methods_supported as string[])
      : undefined;
  const metadata: AuthServerMetadata = {
    issuer,
    authorizationEndpoint: authorization,
    tokenEndpoint: token,
    ...(registration !== undefined ? { registrationEndpoint: registration } : {}),
    ...(revocation !== undefined ? { revocationEndpoint: revocation } : {}),
    ...(methods !== undefined ? { codeChallengeMethods: methods } : {}),
    ...(body.client_id_metadata_document_supported === true
      ? { clientIdMetadataDocumentSupported: true }
      : {}),
    ...(body.authorization_response_iss_parameter_supported === true
      ? { authorizationResponseIssParameterSupported: true }
      : {}),
  };
  return { kind: "accepted", metadata };
}

/** What a sign-in keeps of its authorization server, for refreshing and signing out later. */
export function discoveryStateFor(
  metadata: AuthServerMetadata,
  resource: string,
): OAuthDiscoveryState {
  return {
    tokenEndpoint: metadata.tokenEndpoint,
    authorizationEndpoint: metadata.authorizationEndpoint,
    ...(metadata.registrationEndpoint
      ? { registrationEndpoint: metadata.registrationEndpoint }
      : {}),
    ...(metadata.revocationEndpoint ? { revocationEndpoint: metadata.revocationEndpoint } : {}),
    resource,
  };
}

/**
 * Where an issuer's metadata may live. RFC 8414 inserts its well-known suffix between
 * the host and the issuer's path; OpenID Connect Discovery appends its suffix to the
 * path. For an issuer without a path both are at the origin's root.
 */
function authServerMetadataCandidates(issuer: string): string[] {
  const url = URL.parse(issuer);
  if (!url) return [];
  const path = url.pathname.replace(/\/+$/, "");
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
}

/** Where protected resource metadata may be found, and the resource identifier it was published for. */
interface ResourceMetadataCandidate {
  url: string;
  publishedFor: string;
}

type ResourceMetadataReading =
  | { kind: "accepted"; authServer: string }
  | { kind: "rejected"; reason: string }
  | { kind: "unusable" };

/**
 * The authorization server named by the first metadata document that describes this
 * resource. A document describing another resource is never trusted, and when one was
 * found but none qualified, the first reason is reported instead of a silent fallback.
 */
async function discoverProtectedResourceAuthServer(
  serverUrl: string,
  resourceMetadataUrl: string | null,
): Promise<string | null> {
  const candidates = resourceMetadataUrl
    ? [challengeMetadataCandidate(serverUrl, resourceMetadataUrl)]
    : protectedResourceCandidates(serverUrl);
  let rejection: string | null = null;
  for (const candidate of candidates) {
    const body = await fetchJson(candidate.url);
    if (!body) continue;
    const reading = readProtectedResourceMetadata(body, serverUrl, candidate.publishedFor);
    if (reading.kind === "accepted") return reading.authServer;
    if (reading.kind === "rejected") rejection ??= reading.reason;
  }
  if (rejection !== null) {
    throw new Error(`protected resource metadata for ${serverUrl} was refused: ${rejection}`);
  }
  return null;
}

/**
 * A metadata URL from the server's own challenge, held to the same URL policy and
 * never a step down from the resource's https. A relative one resolves on the resource.
 */
function challengeMetadataCandidate(
  serverUrl: string,
  reference: string,
): ResourceMetadataCandidate {
  const resolved = URL.parse(reference, serverUrl)?.href ?? reference;
  const downgrade =
    URL.parse(serverUrl)?.protocol === "https:" && !resolved.startsWith("https:")
      ? "it leaves https"
      : null;
  const problem = oauthUrlProblem(resolved) ?? downgrade;
  if (problem) {
    throw new Error(
      `the resource metadata URL in the server's challenge is not allowed: ${problem}`,
    );
  }
  return { url: resolved, publishedFor: serverUrl };
}

/**
 * RFC 9728: the document's `resource` must be the resource being signed in to, or the
 * identifier its well-known location was derived from, before its servers are believed.
 */
function readProtectedResourceMetadata(
  body: Record<string, unknown>,
  serverUrl: string,
  publishedFor: string,
): ResourceMetadataReading {
  if (typeof body.resource !== "string")
    return { kind: "rejected", reason: "it names no resource" };
  const declared = canonicalResource(body.resource);
  const described = [serverUrl, publishedFor].map(canonicalResource);
  if (declared === null || !described.includes(declared)) {
    return { kind: "rejected", reason: `its resource is not ${serverUrl}` };
  }
  const servers = body.authorization_servers;
  const authServer = Array.isArray(servers)
    ? servers.find((server): server is string => typeof server === "string")
    : undefined;
  return authServer ? { kind: "accepted", authServer } : { kind: "unusable" };
}

/** A resource identifier compared without its fragment, default port, or trailing slashes. */
function canonicalResource(value: string): string | null {
  const url = URL.parse(value);
  if (!url) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

function protectedResourceCandidates(serverUrl: string): ResourceMetadataCandidate[] {
  const url = URL.parse(serverUrl);
  if (!url) return [];
  const path = url.pathname.replace(/\/+$/, "");
  const root = {
    url: `${url.origin}/.well-known/oauth-protected-resource`,
    publishedFor: url.origin,
  };
  if (!path) return [root];
  return [
    {
      url: `${url.origin}/.well-known/oauth-protected-resource${path}`,
      publishedFor: `${url.origin}${path}`,
    },
    root,
  ];
}

/**
 * The first candidate document that names this issuer. When documents were found but
 * none qualified, the first reason is reported instead of a silent fallback.
 */
async function discoverFromIssuer(issuer: string): Promise<AuthServerMetadata | null> {
  requireOAuthUrl(issuer, `authorization server ${issuer}`);
  if (URL.parse(issuer)?.search) {
    throw new Error(`the authorization server ${issuer} is not allowed: an issuer has no query`);
  }
  let rejection: string | null = null;
  for (const url of authServerMetadataCandidates(issuer)) {
    const body = await fetchJson(url);
    if (!body) continue;
    const reading = readAuthServerMetadata(body, issuer);
    if (reading.kind === "accepted") return reading.metadata;
    rejection ??= reading.reason;
  }
  if (rejection !== null) {
    throw new Error(`authorization server metadata for ${issuer} was refused: ${rejection}`);
  }
  return null;
}

/**
 * Without protected resource metadata, the server itself is taken as the issuer:
 * first with its path, then as its bare origin.
 */
function serverIssuerCandidates(serverUrl: string): string[] {
  try {
    const url = new URL(serverUrl);
    const path = url.pathname.replace(/\/+$/, "");
    return path ? [`${url.origin}${path}`, url.origin] : [url.origin];
  } catch {
    return [];
  }
}

/**
 * The authorization server for an MCP server: the one its protected resource metadata
 * names, else the server itself taken as issuer. Each issuer is tried once.
 */
export async function discoverAuthServer(options: {
  serverUrl: string;
  resourceMetadataUrl?: string | null;
}): Promise<AuthServerMetadata> {
  const named = await discoverProtectedResourceAuthServer(
    options.serverUrl,
    options.resourceMetadataUrl ?? null,
  );
  const issuers = new Set([
    ...(named ? [named] : []),
    ...serverIssuerCandidates(options.serverUrl),
  ]);
  for (const issuer of issuers) {
    const metadata = await discoverFromIssuer(issuer);
    if (metadata) return metadata;
  }
  throw new Error(`OAuth discovery failed for ${options.serverUrl}`);
}
