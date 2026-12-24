function parseWholeMs(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/** `MCP_TOOL_TIMEOUT`: the total time a tool call may take, in milliseconds. */
export function mcpToolTimeoutMs(): number | null {
  const configured = parseWholeMs(process.env.MCP_TOOL_TIMEOUT);
  return configured !== null && configured > 0 ? configured : null;
}

/**
 * `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`: how long a tool call may go without a
 * sign of life, in milliseconds. Zero or less turns the idle limit off.
 */
export function mcpToolIdleTimeoutMs(): number | null {
  return parseWholeMs(process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT);
}

/**
 * `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`: how long a tool call runs in the
 * foreground before it moves to the background, in milliseconds. Zero turns
 * the move off; null when unset or unreadable.
 */
export function mcpAutoBackgroundOverrideMs(): number | null {
  return parseWholeMs(process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS);
}
