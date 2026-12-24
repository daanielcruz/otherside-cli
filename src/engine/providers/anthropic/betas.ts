import { isRecord } from "@/kernel/std/value-guards.ts";

export const CLAUDE_CODE_BETA = "claude-code-20250219";
export const OAUTH_BETA = "oauth-2025-04-20";
export const CONTEXT_1M_BETA = "context-1m-2025-08-07";
export const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
export const REDACT_THINKING_BETA = "redact-thinking-2026-02-12";
export const THINKING_TOKEN_COUNT_BETA = "thinking-token-count-2026-05-13";
export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";
export const PROMPT_CACHING_SCOPE_BETA = "prompt-caching-scope-2026-01-05";
export const ADVANCED_TOOL_USE_BETA = "advanced-tool-use-2025-11-20";
export const TOOL_SEARCH_TOOL_BETA = "tool-search-tool-2025-10-19";
export const EFFORT_BETA = "effort-2025-11-24";
export const EXTENDED_CACHE_TTL_BETA = "extended-cache-ttl-2025-04-11";
export const STRUCTURED_OUTPUTS_BETA = "structured-outputs-2025-12-15";
export const FAST_MODE_BETA = "fast-mode-2026-02-01";
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
export const SIDE_QUERY_BETA = "claude-code-side-query-2026-09-29";

function requestTools(body: unknown): Array<Record<string, unknown>> {
  if (!isRecord(body) || !Array.isArray(body.tools)) return [];
  return body.tools.filter(isRecord);
}

/** A body that declares tools for later loading through ToolSearch. */
export function requestUsesDeferredToolLoading(body: unknown): boolean {
  const tools = requestTools(body);
  return (
    tools.some((tool) => tool.name === "ToolSearch") &&
    tools.some((tool) => tool.defer_loading === true)
  );
}

export function requestOutputConfigHas(body: unknown, field: "format" | "effort"): boolean {
  return isRecord(body) && isRecord(body.output_config) && field in body.output_config;
}
