import {
  matches,
  TRANSIENT_NETWORK_CODES,
  TRANSIENT_NETWORK_PATTERNS,
} from "@/engine/providers/_shared/error-rules.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

const USAGE_ERROR_TEXT: Partial<Record<ProviderId, (message: string) => string>> = {
  codex: codexUsageErrorMessage,
  antigravity: antigravityUsageErrorMessage,
  kimi: kimiUsageErrorMessage,
  deepseek: deepseekBalanceErrorMessage,
  zai: planQuotaErrorMessage,
  minimax: planQuotaErrorMessage,
  "opencode-go": openCodeGoUsageErrorMessage,
  xai: planQuotaErrorMessage,
};

/** A failed usage refresh in plain words; a failure no rule names keeps its raw message. */
export function usageErrorText(provider: ProviderId, message: string): string {
  if (isNetworkFailure(message)) {
    return `Couldn't reach ${unresolvedHost(message) ?? providerDisplayName(provider)}`;
  }
  const describe = USAGE_ERROR_TEXT[provider];
  if (describe) return describe(message);
  return `Unable to update ${providerDisplayName(provider)} usage: ${message}`;
}

function isNetworkFailure(message: string): boolean {
  if (matches(TRANSIENT_NETWORK_PATTERNS, message)) return true;
  return (message.match(/\w+/g) ?? []).some((word) => TRANSIENT_NETWORK_CODES.has(word));
}

/** A DNS failure names the host it could not resolve: "getaddrinfo ENOTFOUND api.anthropic.com". */
function unresolvedHost(message: string): string | null {
  return /\b(?:ENOTFOUND|EAI_AGAIN)\s+([\w.-]+)/.exec(message)?.[1] ?? null;
}

function codexUsageErrorMessage(message: string): string {
  if (
    /not logged in|codex account authentication required|HTTP 401|codex refresh 40[013]/i.test(
      message,
    )
  ) {
    return "Codex is not logged in. Run /login codex to view usage.";
  }
  return `Unable to update Codex usage: ${message}`;
}

function antigravityUsageErrorMessage(message: string): string {
  if (/not logged in|HTTP 401|antigravity refresh 40[013]/i.test(message)) {
    return "Antigravity is not logged in. Run /login antigravity to view usage.";
  }
  return `Unable to update Antigravity usage: ${message}`;
}

function kimiUsageErrorMessage(message: string): string {
  if (/no kimi API key|not configured|missing/i.test(message)) {
    return "Kimi is not configured. Run /login kimi to view usage.";
  }
  if (/HTTP 401|unauthorized|authorization failed/i.test(message)) {
    return "Authorization failed. Please check your API key.";
  }
  if (/HTTP 404|not found/i.test(message)) {
    return "Usage endpoint not available. Try Kimi for Coding.";
  }
  return `Unable to update Kimi usage: ${message}`;
}

function deepseekBalanceErrorMessage(message: string): string {
  if (/HTTP 401|unauthorized|forbidden|HTTP 40[03]/i.test(message)) {
    return "DeepSeek key cannot read balance. Check key permissions.";
  }
  return `Unable to fetch DeepSeek balance: ${message}`;
}

function planQuotaErrorMessage(message: string): string {
  if (/HTTP 401|unauthorized|forbidden|HTTP 40[13]/i.test(message)) {
    return "Key cannot read plan quota. Check key permissions.";
  }
  return `Unable to fetch plan quota: ${message}`;
}

function openCodeGoUsageErrorMessage(message: string): string {
  if (/not logged in|HTTP 401|opencode-go token refresh 40[013]|session expired/i.test(message)) {
    return "OpenCode Go is not logged in. Run /login opencode-go to view usage.";
  }
  if (/HTTP 403|EntitlementError|active opencode go subscription/i.test(message)) {
    return "This OpenCode workspace does not have an active OpenCode Go subscription.";
  }
  return `Unable to update OpenCode Go usage: ${message}`;
}
