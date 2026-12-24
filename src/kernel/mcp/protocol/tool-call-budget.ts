import { mcpToolIdleTimeoutMs, mcpToolTimeoutMs } from "@/kernel/config/mcp-tool-timeouts.ts";
import { formatDurationCompact } from "@/kernel/std/text/format.ts";
import { configuredTimeoutMs, MIN_REQUEST_TIMEOUT_MS } from "./constants.ts";
import type { DeadlineExpiry, RequestBudget } from "./request-deadline.ts";
import { McpTimeoutError, type McpTransport } from "./types.ts";

const DEFAULT_TOOL_CALL_TOTAL_MS = 100_000_000;
const LOCAL_TOOL_CALL_IDLE_MS = 1_800_000;
const REMOTE_TOOL_CALL_IDLE_MS = 300_000;
// A timer delay above a signed 32-bit int fires immediately.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** How long a tool call on one server may run, and how long it may stay silent. */
export interface ToolCallLimits {
  totalMs: number;
  /** Null when silence alone never ends a call. */
  idleMs: number | null;
}

/**
 * A tool call can legitimately run for hours, so it is not held to the request
 * timeout. Its total comes from the server's own `timeout`, else
 * `MCP_TOOL_TIMEOUT`, else a default long enough to never matter. A call that
 * goes silent ends sooner: after 30 minutes on a local process, 5 minutes on a
 * remote server, or `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`. The idle wait never
 * undercuts the server's own `timeout`, and only applies below the total.
 */
export function toolCallLimits(config: { type: McpTransport; timeout?: number }): ToolCallLimits {
  const serverTimeoutMs = configuredTimeoutMs(config.timeout);
  const totalMs = clampTimer(serverTimeoutMs ?? mcpToolTimeoutMs() ?? DEFAULT_TOOL_CALL_TOTAL_MS);
  const silenceMs = mcpToolIdleTimeoutMs() ?? defaultIdleMs(config.type);
  if (silenceMs <= 0) return { totalMs, idleMs: null };
  const idleMs = Math.max(silenceMs, serverTimeoutMs ?? 0, MIN_REQUEST_TIMEOUT_MS);
  return { totalMs, idleMs: idleMs < totalMs ? idleMs : null };
}

function defaultIdleMs(type: McpTransport): number {
  return type === "stdio" ? LOCAL_TOOL_CALL_IDLE_MS : REMOTE_TOOL_CALL_IDLE_MS;
}

function clampTimer(ms: number): number {
  return Math.min(Math.max(ms, MIN_REQUEST_TIMEOUT_MS), MAX_TIMER_DELAY_MS);
}

/** The budget one call to `tool` runs under; its error names the limit that ran out. */
export function toolCallBudget(limits: ToolCallLimits, tool: string): RequestBudget {
  return {
    ...limits,
    exhausted: (expiry) => new McpTimeoutError(toolCallTimeoutMessage(tool, expiry)),
  };
}

function toolCallTimeoutMessage(tool: string, expiry: DeadlineExpiry): string {
  const after = formatDurationCompact(expiry.afterMs);
  if (expiry.limit === "idle") {
    return `MCP tool \`${tool}\` timed out after ${after} with no response or progress (idle limit). Raise the server's "timeout" or CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT (ms; 0 disables) to allow longer silence.`;
  }
  return `MCP tool \`${tool}\` timed out after ${after} (total limit). Raise the server's "timeout" or MCP_TOOL_TIMEOUT (ms) to allow longer calls.`;
}
