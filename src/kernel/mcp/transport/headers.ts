import { resolveAuthHeader } from "@/kernel/mcp/oauth/credentials.ts";
import type { RemoteServerConfig } from "@/kernel/mcp/protocol/types.ts";
import type { RedirectDecision } from "@/kernel/std/fetch-redirects.ts";
import { clientCapabilitiesHeaders } from "./capabilities.ts";

export async function buildHeaders(options: {
  serverName: string;
  config: RemoteServerConfig;
}): Promise<Record<string, string>> {
  const { serverName, config } = options;
  const out: Record<string, string> = { ...clientCapabilitiesHeaders() };
  if (config.headers) {
    for (const [key, value] of Object.entries(config.headers)) out[key] = value;
  }
  if (out.Authorization || out.authorization) return out;
  const credential = await resolveAuthHeader({ serverName, serverUrl: config.url });
  if (credential.kind === "header") out.Authorization = credential.value;
  return out;
}

export function hasManualAuthHeader(config: RemoteServerConfig): boolean {
  const headers = config.headers ?? {};
  return Boolean(headers.Authorization || headers.authorization);
}

export function sameOrigin(first: string | URL, second: string | URL): boolean {
  try {
    const origin = new URL(first).origin;
    return origin !== "null" && origin === new URL(second).origin;
  } catch {
    return false;
  }
}

/** The headers a request to `destination` carries: Authorization only on the resource's own origin. */
export function headersForDestination(
  headers: Record<string, string>,
  resourceUrl: string,
  destination: string,
): Record<string, string> {
  if (sameOrigin(resourceUrl, destination)) return headers;
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "authorization"),
  );
}

/**
 * A server redirect keeps the credentials only on its own origin. A hop to another
 * origin goes without Authorization, and a hop from https down to plain http is never taken.
 */
export function credentialRedirectRule(from: URL, to: URL): RedirectDecision {
  if (to.protocol !== "https:" && to.protocol !== "http:") return "refuse";
  if (from.protocol === "https:" && to.protocol !== "https:") return "refuse";
  return from.origin === to.origin ? "follow" : "drop-authorization";
}
