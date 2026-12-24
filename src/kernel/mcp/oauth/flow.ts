import type { McpAuthChallenge } from "@/kernel/mcp/protocol/types.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { clipWithCount } from "@/kernel/std/text/text.ts";
import { discoverAuthServer, discoveryStateFor, oauthErrorCode } from "./discovery.ts";
import { describeMcpError } from "./errors.ts";
import { buildAuthorizeUrl, findFreePort } from "./loopback.ts";
import { createPkcePair, PKCE_METHOD, randomUrlSafe } from "./pkce.ts";
import { clientMetadataRejection, resolveOAuthClient } from "./registration.ts";
import { exchangeAuthorizationCode, OAuthEndpointError } from "./token-endpoint.ts";
import { loadOAuthRecord, type OAuthClientCredentials, patchOAuthRecord } from "./token-store.ts";

export interface OAuthFlowOptions {
  serverName: string;
  baseUrl: string;
  /** The configured scope; it wins over the one the server's challenge asked for. */
  scope?: string;
  clientId?: string;
  callbackPort?: number;
  /** The 401 challenge that prompted this sign-in, when one was seen. */
  challenge?: McpAuthChallenge;
  abortSignal?: AbortSignal;
  /** False when a client opens the authorize address itself; the flow then opens nothing. */
  opensBrowser?: boolean;
}

export type OAuthFlowOutcome =
  | { kind: "saved"; expiresAt: number }
  | { kind: "failed"; reason: string };

export interface OAuthFlowResult {
  authUrl: string;
  callbackPort: number;
  done: Promise<OAuthFlowOutcome>;
  /** Completes the flow from the callback URL pasted back from the browser. */
  submitCallbackUrl: (input: string) => void;
  /**
   * Whether pasted text would complete this flow: nothing when it would, else the sentence
   * saying why not. Takes nothing from the flow, which keeps waiting either way.
   */
  checkCallbackUrl: (input: string) => string | undefined;
}

type OAuthFlowStarter = (options: OAuthFlowOptions) => Promise<OAuthFlowResult>;
let oauthFlowStarterOverride: OAuthFlowStarter | null = null;

export function setMcpOAuthFlowStarterForTests(starter: OAuthFlowStarter | null): void {
  oauthFlowStarterOverride = starter;
}

const REDIRECT_PATH = "/oauth/callback";
/** How long a sign-in waits for its redirect before it gives up. */
export const OAUTH_CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const STATE_BYTE_LENGTH = 32;
const REJECTED_CODE_REASON =
  "The authorization code was rejected (invalid_grant). Browser consent may have succeeded, but MCP sign-in did not complete. It is safe to retry sign-in from otherside; do not reload or paste this callback again. If it repeats, check code expiry/reuse, the client ID, redirect URI and PKCE binding with the server owner, and confirm the configured MCP URL.";

export async function startOAuthFlow(options: OAuthFlowOptions): Promise<OAuthFlowResult> {
  if (oauthFlowStarterOverride) return oauthFlowStarterOverride(options);
  const metadata = await discoverAuthServer({
    serverUrl: options.baseUrl,
    resourceMetadataUrl: options.challenge?.resourceMetadataUrl ?? null,
  });
  const methods = metadata.codeChallengeMethods;
  if (methods && !methods.includes(PKCE_METHOD)) {
    throw new Error(
      `${options.serverName}'s authorization server does not offer PKCE with ${PKCE_METHOD}, which signing in requires`,
    );
  }
  const scope = options.scope ?? options.challenge?.scope ?? undefined;
  const port = options.callbackPort ?? (await findFreePort());
  const redirectUri = `http://127.0.0.1:${port}${REDIRECT_PATH}`;
  const savedClient = loadOAuthRecord(options.serverName, options.baseUrl).client;
  const client = options.clientId
    ? savedClient?.clientId === options.clientId
      ? savedClient
      : { clientId: options.clientId }
    : await resolveOAuthClient({ serverName: options.serverName, metadata, redirectUri, scope });
  const pkce = await createPkcePair();
  const state = randomUrlSafe(STATE_BYTE_LENGTH);
  const resource = options.baseUrl;

  const discovery = discoveryStateFor(metadata, resource);
  await patchOAuthRecord(options.serverName, { discovery }, options.baseUrl);

  const authUrl = buildAuthorizeUrl(metadata.authorizationEndpoint, {
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: pkce.method,
    resource,
    ...(scope ? { scope } : {}),
  });

  const exchange: CodeExchanger = {
    tokenEndpoint: metadata.tokenEndpoint,
    client,
    verifier: pkce.verifier,
    redirectUri,
    resource,
    serverName: options.serverName,
  };

  const session = createCallbackSession({
    port,
    state,
    issuer: metadata.issuer,
    issuerParameterRequired: metadata.authorizationResponseIssParameterSupported === true,
    exchange,
    ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
  });

  if (options.opensBrowser !== false) openBrowser(authUrl);

  return {
    authUrl,
    callbackPort: port,
    done: session.done,
    submitCallbackUrl: session.submitCallbackUrl,
    checkCallbackUrl: session.checkCallbackUrl,
  };
}

interface CodeExchanger {
  tokenEndpoint: string;
  client: OAuthClientCredentials;
  verifier: string;
  redirectUri: string;
  resource: string;
  serverName: string;
}

/**
 * The client is saved together with the token it was issued, so an abandoned or failed
 * sign-in leaves the saved token refreshable with the client that obtained it.
 */
async function redeemCode(exchange: CodeExchanger, code: string): Promise<OAuthFlowOutcome> {
  try {
    const token = await exchangeAuthorizationCode({
      tokenEndpoint: exchange.tokenEndpoint,
      client: exchange.client,
      code,
      codeVerifier: exchange.verifier,
      redirectUri: exchange.redirectUri,
      resource: exchange.resource,
    });
    await patchOAuthRecord(
      exchange.serverName,
      { client: exchange.client, token },
      exchange.resource,
    );
    return { kind: "saved", expiresAt: token.expiresAt ?? 0 };
  } catch (e) {
    const code = e instanceof OAuthEndpointError ? e.code : null;
    if (code === "invalid_grant") return { kind: "failed", reason: REJECTED_CODE_REASON };
    const reason =
      clientMetadataRejection(exchange.serverName, exchange.client, code) ??
      describeMcpError(exchange.serverName, e);
    return { kind: "failed", reason };
  }
}

interface CallbackSessionOptions {
  port: number;
  state: string;
  /** The authorization server the request went to; a returned `iss` must name it. */
  issuer: string;
  /** The server promised `iss` on every response, so one without it is refused. */
  issuerParameterRequired: boolean;
  exchange: CodeExchanger;
  abortSignal?: AbortSignal;
}

interface CallbackSession {
  done: Promise<OAuthFlowOutcome>;
  submitCallbackUrl: (input: string) => void;
  checkCallbackUrl: (input: string) => string | undefined;
}

/** What one authorization response means for the flow, read in the order that binds it. */
type AuthorizationResponse =
  | { kind: "foreign" }
  | { kind: "failed"; reason: string }
  | { kind: "code"; code: string };

const FOREIGN_RESPONSE_PAGE = "This response does not belong to the sign-in in progress.";
const FINISHED_FLOW_PAGE = "This sign-in has already finished. You can close this window.";
const WRONG_PASTE = "Paste the full address your browser ended on.";
const FINISHED_PASTE = "This sign-in has already finished.";

function createCallbackSession(options: CallbackSessionOptions): CallbackSession {
  let settle: (outcome: OAuthFlowOutcome) => void = () => {};
  const done = new Promise<OAuthFlowOutcome>((resolve) => {
    settle = resolve;
  });
  /** Set the moment one response is taken, before anything is awaited, so no second exchange starts. */
  let consumed = false;
  let stopped = false;

  const server = Bun.serve({
    port: options.port,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== REDIRECT_PATH) {
        return new Response("not found", { status: 404 });
      }
      const response = readAuthorizationResponse(url.searchParams, options);
      if (response.kind === "foreign") return new Response(FOREIGN_RESPONSE_PAGE, { status: 400 });
      if (consumed) return new Response(FINISHED_FLOW_PAGE, { status: 409 });
      consumed = true;
      if (response.kind === "failed") {
        finish({ kind: "failed", reason: response.reason });
        return new Response(
          `Authorization failed: ${response.reason}. You can close this window.`,
          {
            status: 400,
          },
        );
      }
      const outcome = await redeemCode(options.exchange, response.code);
      finish(outcome);
      if (outcome.kind === "saved") {
        return new Response(
          "Authorization complete. You can close this window and return to otherside.",
          { status: 200 },
        );
      }
      return new Response(`Sign-in could not be completed. ${outcome.reason}`, { status: 500 });
    },
  });

  const timer = setTimeout(
    () => finish({ kind: "failed", reason: "callback timeout" }),
    OAUTH_CALLBACK_TIMEOUT_MS,
  );
  const abortSignal = options.abortSignal;
  const abort = (): void => finish({ kind: "failed", reason: "aborted" });

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    abortSignal?.removeEventListener("abort", abort);
    try {
      server.stop();
    } catch {}
  }

  function finish(outcome: OAuthFlowOutcome): void {
    consumed = true;
    settle(outcome);
    stop();
  }

  /**
   * The browser's address bar after authorizing, pasted back when the loopback page
   * could not load. It must be this flow's callback address carrying this flow's state;
   * a bare code cannot be bound to the flow and is refused.
   */
  function submitCallbackUrl(input: string): void {
    if (consumed) return;
    const pasted = URL.parse(input.trim());
    if (!pasted) {
      finish({ kind: "failed", reason: PASTE_FULL_URL_REASON });
      return;
    }
    if (!isCallbackAddress(pasted, options.exchange.redirectUri)) {
      finish({ kind: "failed", reason: "the pasted URL is not this sign-in's callback address" });
      return;
    }
    const response = readAuthorizationResponse(pasted.searchParams, options);
    if (response.kind === "foreign") {
      finish({ kind: "failed", reason: "the pasted URL belongs to another sign-in" });
      return;
    }
    consumed = true;
    if (response.kind === "failed") {
      finish({ kind: "failed", reason: response.reason });
      return;
    }
    void redeemCode(options.exchange, response.code).then(finish);
  }

  function checkCallbackUrl(input: string): string | undefined {
    if (consumed) return FINISHED_PASTE;
    const pasted = URL.parse(input.trim());
    if (
      !pasted ||
      !isCallbackAddress(pasted, options.exchange.redirectUri) ||
      readAuthorizationResponse(pasted.searchParams, options).kind === "foreign"
    )
      return WRONG_PASTE;
    return undefined;
  }

  if (abortSignal) {
    if (abortSignal.aborted) abort();
    else abortSignal.addEventListener("abort", abort, { once: true });
  }

  return { done, submitCallbackUrl, checkCallbackUrl };
}

const PASTE_FULL_URL_REASON =
  "paste the full URL from the browser's address bar, not only the code";

function isCallbackAddress(pasted: URL, redirectUri: string): boolean {
  const expected = new URL(redirectUri);
  return (
    pasted.protocol === expected.protocol &&
    pasted.hostname === expected.hostname &&
    pasted.port === expected.port &&
    pasted.pathname === expected.pathname
  );
}

/**
 * A response counts only when its state is this flow's; anything else is someone
 * else's and leaves the flow waiting. Then the issuer, then an error, then the code.
 */
function readAuthorizationResponse(
  params: URLSearchParams,
  options: CallbackSessionOptions,
): AuthorizationResponse {
  if (params.get("state") !== options.state) return { kind: "foreign" };
  const issuerMismatch = issuerProblem(params, options);
  if (issuerMismatch) return { kind: "failed", reason: issuerMismatch };
  if (params.get("error")) {
    const { serverName, client } = options.exchange;
    const rejection = clientMetadataRejection(
      serverName,
      client,
      oauthErrorCode(params.get("error")),
    );
    if (rejection) return { kind: "failed", reason: rejection };
    const scrub = (text: string): string => describeMcpError(serverName, text);
    return { kind: "failed", reason: authorizationErrorMessage(params, scrub) };
  }
  const code = params.get("code");
  if (!code) return { kind: "failed", reason: "the authorization response has no code" };
  return { kind: "code", code };
}

/**
 * RFC 9207: a returned `iss` must name the server the request went to, and a server
 * that promised one must send it. Checked before any error or code is believed.
 */
function issuerProblem(
  params: URLSearchParams,
  expected: { issuer: string; issuerParameterRequired: boolean },
): string | null {
  const returned = params.get("iss");
  if (returned === null) {
    return expected.issuerParameterRequired ? "the authorization response has no issuer" : null;
  }
  return returned === expected.issuer
    ? null
    : "the authorization response came from a different issuer";
}

const MAX_ERROR_DESCRIPTION_CHARS = 300;
const MAX_ERROR_URI_CHARS = 200;
const MAX_ERROR_LINE_CHARS = 500;

/**
 * An RFC 6749 error redirect as one bounded line: the code, then its description and
 * reference when sent. Every part is the server's text, so each is scrubbed before it is
 * cut, and the reference is shown only when it is a plain http(s) URL short enough to keep.
 */
function authorizationErrorMessage(
  params: URLSearchParams,
  scrub: (text: string) => string,
): string {
  const code = oauthErrorCode(params.get("error")) ?? "an unreadable error code";
  const description = params.get("error_description");
  const reference = errorReference(params.get("error_uri"));
  const line = [
    `OAuth error: ${code}`,
    description ? ` - ${clipWithCount(scrub(description), MAX_ERROR_DESCRIPTION_CHARS)}` : "",
    reference ? ` (See: ${scrub(reference)})` : "",
  ].join("");
  return clipWithCount(line, MAX_ERROR_LINE_CHARS);
}

function errorReference(value: string | null): string | null {
  if (!value || value.length > MAX_ERROR_URI_CHARS) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" || url?.protocol === "http:" ? value : null;
}
