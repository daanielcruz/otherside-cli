import { providerEndpoint } from "@/devtools/config.ts";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";

/** The public OpenAI API a Platform key signs: otherside speaks it as itself. */
export const PLATFORM_BASE_URL = providerEndpoint("codex", "platform", "https://api.openai.com/v1");
export const PLATFORM_RESPONSES_URL = `${PLATFORM_BASE_URL}/responses`;
export const PLATFORM_MODELS_URL = `${PLATFORM_BASE_URL}/models`;

const FEDRAMP_KEY_PREFIXES = ["sk-proj-fedramp-", "sk-svcacct-fedramp-"] as const;

/** Whether a key belongs to a FedRAMP organization, whose requests say so in a header. */
export function isFedrampApiKey(apiKey: string): boolean {
  return FEDRAMP_KEY_PREFIXES.some((prefix) => apiKey.startsWith(prefix));
}

/** Headers every Platform request carries: the key, who sends it, and the FedRAMP mark when it applies. */
function platformHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": othersideUserAgent(),
    ...(isFedrampApiKey(apiKey) ? { "X-OpenAI-Fedramp": "true" } : {}),
  };
}

/** Headers of a streamed Responses request. */
export function platformStreamHeaders(apiKey: string): Record<string, string> {
  return {
    ...platformHeaders(apiKey),
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
}

/** Headers of a JSON read such as the model list. */
export function platformJsonHeaders(apiKey: string): Record<string, string> {
  return { ...platformHeaders(apiKey), Accept: "application/json" };
}
