import type { ConfirmationContent } from "@/engine/extensions/confirmations.ts";
import { OperationFailure, type OperationProgress } from "@/engine/extensions/operations.ts";
import { maskMcpUrl } from "@/kernel/mcp/display.ts";
import { parseWwwAuthenticate } from "@/kernel/mcp/oauth/discovery.ts";
import { describeMcpError } from "@/kernel/mcp/oauth/errors.ts";
import { OAUTH_CALLBACK_TIMEOUT_MS, startOAuthFlow } from "@/kernel/mcp/oauth/flow.ts";
import { signOutOAuth } from "@/kernel/mcp/oauth/revocation.ts";
import { clearedAuthenticationMessage } from "@/kernel/mcp/outcome-message.ts";
import { PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import type { McpAuthChallenge, RemoteServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { displayMcpServerName } from "@/kernel/mcp/protocol/wire-name.ts";
import { credentialRedirectRule } from "@/kernel/mcp/transport/headers.ts";
import { fetchFollowingRedirects } from "@/kernel/std/fetch-redirects.ts";

const PROBE_TIMEOUT_MS = 30_000;

/** A server definition a person can sign in to: a remote one without its own Authorization header. */
export function signsInWithOAuth(
  config: { type: string; headers?: Record<string, string> } | null,
): config is RemoteServerConfig {
  if (config?.type !== "http" && config?.type !== "sse") return false;
  return !Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization");
}

export function signInConfirmation(name: string, config: RemoteServerConfig): ConfirmationContent {
  const title = displayMcpServerName(name);
  return {
    title: `Sign in to "${title}"?`,
    effect: "execute",
    summary: `Conversations will reach ${title} with the account you sign in with.`,
    runs: [
      {
        kind: "address",
        label: "Opens this address in your browser",
        text: maskMcpUrl(config.url),
      },
    ],
    warnings: ["The agent will be able to act with that account through this server's tools."],
    confirmLabel: "Sign in",
    danger: false,
  };
}

export function signOutConfirmation(name: string): ConfirmationContent {
  const title = displayMcpServerName(name);
  return {
    title: `Sign out of "${title}"?`,
    effect: "change",
    summary: `The sign-in kept for ${title} is deleted.`,
    runs: [],
    warnings: [],
    confirmLabel: "Sign out",
    danger: true,
  };
}

/** The first request a client makes to the server: the HTTP handshake, or opening the SSE stream. */
function firstRequest(
  config: RemoteServerConfig,
): RequestInit & { headers: Record<string, string> } {
  const headers = { ...config.headers };
  if (config.type === "sse")
    return { method: "GET", headers: { ...headers, Accept: "text/event-stream" } };
  return {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "otherside", version: "0" },
      },
    }),
  };
}

/**
 * The challenge the server gives a client that is not signed in. One request on a connection of
 * its own, without the stored sign-in, so no conversation's connection and no stored sign-in is
 * touched. A server that does not refuse it asks for no sign-in, and the operation says so.
 */
export async function signedOutChallenge(
  name: string,
  config: RemoteServerConfig,
  signal: AbortSignal,
): Promise<McpAuthChallenge> {
  let response: Response;
  try {
    response = await fetchFollowingRedirects({
      fetchImpl: (input, init) => fetch(input, init),
      url: config.url,
      init: {
        ...firstRequest(config),
        signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
      },
      rule: credentialRedirectRule,
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new OperationFailure(describeMcpError(name, error, config));
  }
  await response.body?.cancel().catch(() => {});
  if (response.status !== 401)
    throw new OperationFailure(
      `${displayMcpServerName(name)} answers without a sign-in, so there is nothing to sign in to.`,
    );
  const challenge = parseWwwAuthenticate(response.headers.get("WWW-Authenticate"));
  return {
    resourceMetadataUrl: challenge?.resourceMetadataUrl ?? null,
    scope: challenge?.scope ?? null,
  };
}

/**
 * Signs in to a remote server through a browser the client opens: waits on the address until
 * the agent's loopback listener receives the redirect or the person pastes it, then stores the
 * sign-in. Ends with the stored sign-in or the scrubbed reason it was not stored.
 */
export async function signInToServer(input: {
  name: string;
  config: RemoteServerConfig;
  challenge: McpAuthChallenge | undefined;
  progress: OperationProgress;
  now: () => number;
}): Promise<void> {
  const { name, config, progress } = input;
  // Taken before the flow starts its own timer, so the wait expires before the flow gives up.
  const deadline = input.now() + OAUTH_CALLBACK_TIMEOUT_MS;
  let flow: Awaited<ReturnType<typeof startOAuthFlow>>;
  try {
    flow = await startOAuthFlow({
      serverName: name,
      baseUrl: config.url,
      abortSignal: progress.signal,
      opensBrowser: false,
      ...(config.oauthScopes ? { scope: config.oauthScopes } : {}),
      ...(config.oauth?.clientId ? { clientId: config.oauth.clientId } : {}),
      ...(config.oauth?.callbackPort ? { callbackPort: config.oauth.callbackPort } : {}),
      ...(input.challenge ? { challenge: input.challenge } : {}),
    });
  } catch (error) {
    progress.signal.throwIfAborted();
    throw new OperationFailure(describeMcpError(name, error, config));
  }
  progress.wait({
    prompt: { kind: "browser", url: flow.authUrl, supportsPaste: true },
    deadline,
    accept: async (pasted) => {
      const refusal = flow.checkCallbackUrl(pasted);
      if (refusal !== undefined) return refusal;
      flow.submitCallbackUrl(pasted);
      progress.resume("Finishing sign-in…");
      return undefined;
    },
  });
  const outcome = await flow.done;
  progress.signal.throwIfAborted();
  if (outcome.kind === "failed")
    throw new OperationFailure(describeMcpError(name, outcome.reason, config));
}

/** Revokes the sign-in where the server offers it and deletes it here; the sentence says which. */
export async function signOutOfServer(name: string, config: RemoteServerConfig): Promise<string> {
  const outcome = await signOutOAuth(name, config.url);
  return clearedAuthenticationMessage(displayMcpServerName(name), outcome).text;
}
