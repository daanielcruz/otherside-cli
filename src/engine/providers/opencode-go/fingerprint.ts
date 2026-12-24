import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { providerEndpoint } from "@/devtools/config.ts";
import type { WireFingerprint } from "@/engine/contract/types.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export const CLIENT_ID = "otherside";
export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

export const DEFAULT_MESSAGES_URL = "https://opencode.ai/inference/go/openai/v1/chat/completions";
export const DEFAULT_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
export const DEFAULT_DEVICE_CODE_URL = "https://opencode.ai/console/auth/device/code";
export const DEFAULT_TOKEN_URL = "https://opencode.ai/console/auth/device/token";
export const DEFAULT_REVOKE_URL = "https://opencode.ai/console/auth/oauth/revoke";
export const DEFAULT_USER_INFO_URL = "https://opencode.ai/console/api/user";
export const DEFAULT_ORGS_URL = "https://opencode.ai/console/api/orgs";

export function messagesUrl(): string {
  return providerEndpoint("opencode-go", "messages", DEFAULT_MESSAGES_URL);
}

export function usageUrl(): string {
  return providerEndpoint("opencode-go", "usage", DEFAULT_USAGE_URL);
}

export function deviceCodeUrl(): string {
  return providerEndpoint("opencode-go", "loginStart", DEFAULT_DEVICE_CODE_URL);
}

export function tokenUrl(): string {
  return providerEndpoint("opencode-go", "token", DEFAULT_TOKEN_URL);
}

export function revokeUrl(): string {
  return providerEndpoint("opencode-go", "revoke", DEFAULT_REVOKE_URL);
}

export function userInfoUrl(): string {
  return providerEndpoint("opencode-go", "userinfo", DEFAULT_USER_INFO_URL);
}

export function orgsUrl(): string {
  return providerEndpoint("opencode-go", "orgs", DEFAULT_ORGS_URL);
}

export function userAgent(): string {
  return `otherside/${OTHERSIDE_VERSION}`;
}

/**
 * Stable per-conversation session header value shared across main and auxiliary
 * requests so prompt-cache routing stays pinned to the same session.
 */
export function sessionHeaderValue(sessionId: string | undefined): string | null {
  const trimmed = sessionId?.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf("/");
  const owning = slash < 0 ? trimmed : trimmed.slice(0, slash);
  if (!owning) return null;
  return owning.startsWith("ses_") ? owning : `ses_${owning}`;
}

export function requestHeaders(ctx: RequestContext): Record<string, string> {
  const session = sessionHeaderValue(ctx.sessionId);
  return {
    "Content-Type": "application/json",
    "User-Agent": userAgent(),
    ...(session !== null ? { "x-opencode-session": session } : {}),
  };
}

export function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export function fingerprint(ctx: RequestContext): WireFingerprint {
  return {
    userAgent: userAgent(),
    extraHeaders: requestHeaders(ctx),
  };
}
