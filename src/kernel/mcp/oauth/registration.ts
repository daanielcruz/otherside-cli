import { type AuthServerMetadata, postOAuthRequest } from "./discovery.ts";
import { OAuthEndpointError, readOAuthErrorCode } from "./token-endpoint.ts";
import type { OAuthClientCredentials } from "./token-store.ts";

const REGISTRATION_TIMEOUT_MS = 15_000;
/** The codes an authorization server answers with when it does not accept the client itself. */
const CLIENT_REJECTION_CODES: ReadonlySet<string> = new Set([
  "invalid_client",
  "unauthorized_client",
]);

/**
 * How otherside introduces itself to an authorization server: the provider's consent
 * screen names the product and its site, never the MCP server being authorized.
 */
const OAUTH_CLIENT_NAME = "Otherside";
const OAUTH_CLIENT_URI = "https://othersidecli.com";

/**
 * The published client metadata document, itself the client_id at servers that fetch
 * client metadata by URL. It carries the same name and site, and allows the loopback
 * `/oauth/callback` redirect on any port.
 */
export const OAUTH_CLIENT_METADATA_URL = `${OAUTH_CLIENT_URI}/oauth/client-metadata.json`;

/**
 * The client otherside presents to a server it has no configured client for: the
 * metadata document URL where the server accepts one, a dynamic registration where it
 * offers that. With neither, only a client id configured for the server can sign in.
 */
export async function resolveOAuthClient(options: {
  serverName: string;
  metadata: AuthServerMetadata;
  redirectUri: string;
  scope: string | undefined;
}): Promise<OAuthClientCredentials> {
  const { serverName, metadata, redirectUri, scope } = options;
  if (metadata.clientIdMetadataDocumentSupported) return { clientId: OAUTH_CLIENT_METADATA_URL };
  if (!metadata.registrationEndpoint) {
    throw new Error(
      `${serverName}'s authorization server accepts neither a client metadata document nor dynamic registration. ${configureClientIdHint(serverName)}`,
    );
  }
  return registerClient({
    registrationEndpoint: metadata.registrationEndpoint,
    redirectUri,
    scope,
  });
}

function configureClientIdHint(serverName: string): string {
  return `Register otherside with that server and set "oauth": { "clientId": "…" } for ${serverName} in its MCP config.`;
}

/**
 * Why a server refused the published client metadata document it said it accepts, when
 * that is what happened. The sign-in then fails with this reason; it never falls back
 * to another way of registering.
 */
export function clientMetadataRejection(
  serverName: string,
  client: OAuthClientCredentials,
  code: string | null,
): string | null {
  if (client.clientId !== OAUTH_CLIENT_METADATA_URL || code === null) return null;
  if (!CLIENT_REJECTION_CODES.has(code)) return null;
  return `${serverName}'s authorization server says it accepts client metadata documents but rejected otherside's (${code}). ${configureClientIdHint(serverName)}`;
}

/** RFC 7591 metadata for a public, loopback-redirect native client. */
function clientRegistrationMetadata(options: {
  redirectUri: string;
  scope: string | undefined;
}): Record<string, unknown> {
  return {
    client_name: OAUTH_CLIENT_NAME,
    client_uri: OAUTH_CLIENT_URI,
    redirect_uris: [options.redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "native",
    ...(options.scope ? { scope: options.scope } : {}),
  };
}

export async function registerClient(options: {
  registrationEndpoint: string;
  redirectUri: string;
  scope: string | undefined;
}): Promise<OAuthClientCredentials> {
  const { registrationEndpoint, redirectUri, scope } = options;
  const res = await postOAuthRequest({
    url: registrationEndpoint,
    role: "registration endpoint",
    init: {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(clientRegistrationMetadata({ redirectUri, scope })),
      signal: AbortSignal.timeout(REGISTRATION_TIMEOUT_MS),
    },
  });
  if (!res.ok) {
    throw new OAuthEndpointError(
      "dynamic client registration endpoint",
      res.status,
      await readOAuthErrorCode(res),
    );
  }
  const body = (await res.json()) as Record<string, unknown>;
  const clientId = typeof body.client_id === "string" ? body.client_id : null;
  if (!clientId) throw new Error("registration response missing client_id");
  const clientSecret = typeof body.client_secret === "string" ? body.client_secret : undefined;
  return clientSecret ? { clientId, clientSecret } : { clientId };
}
