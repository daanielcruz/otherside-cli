export const MCP_ADD_TRANSPORTS = ["stdio", "sse", "http"] as const;

export const REQUEST_TIMEOUT_MS = 45_000;
export const MIN_REQUEST_TIMEOUT_MS = 1_000;

/** A server's own `timeout` setting, when it is one this client honors. */
export function configuredTimeoutMs(timeout?: number): number | null {
  return typeof timeout === "number" &&
    Number.isFinite(timeout) &&
    timeout >= MIN_REQUEST_TIMEOUT_MS
    ? timeout
    : null;
}

export function effectiveMcpTimeoutMs(timeout?: number): number {
  return configuredTimeoutMs(timeout) ?? REQUEST_TIMEOUT_MS;
}

export const TOOLS_CHANGED_NOTICE = "notifications/tools/list_changed";
export const RESOURCES_CHANGED_NOTICE = "notifications/resources/list_changed";
export const PROMPTS_CHANGED_NOTICE = "notifications/prompts/list_changed";
export const PROGRESS_NOTICE = "notifications/progress";

export const PROTOCOL_VERSION = "2024-11-05";
export const CLIENT_NAME = "otherside";
export const CLIENT_VERSION = "0.6.0-pre";

export const DEFAULT_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {},
};
