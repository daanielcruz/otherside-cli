import { redactMcpText } from "@/kernel/mcp/display.ts";
import type { McpServerConfig, McpServerInspection } from "@/kernel/mcp/index.ts";
import type { McpOutcomeMessage } from "@/kernel/mcp/outcome-message.ts";

/** What a finished sign-in reports once the server has been reconnected with the new credentials. */
export function authenticatedMessage(input: {
  serverName: string;
  config: McpServerConfig;
  inspection: McpServerInspection;
  wasAuthenticated: boolean;
}): McpOutcomeMessage {
  const { serverName, config, inspection, wasAuthenticated } = input;
  if (inspection.status === "connected") {
    const verb = wasAuthenticated ? "Reconnected" : "Connected";
    return { text: `Authentication successful. ${verb} to ${serverName}.`, isError: false };
  }
  if (inspection.status === "needs-auth") {
    return {
      text: `Got new credentials, but ${serverName} rejected them on reconnect. Try re-authenticating, or restart otherside if it persists.`,
      isError: true,
    };
  }
  const detail = inspection.error ? redactMcpText(inspection.error, config) : "";
  return {
    text: detail
      ? `Got new credentials, but reconnecting to ${serverName} failed: ${detail}`
      : `Got new credentials, but reconnecting to ${serverName} failed. Restart otherside to retry.`,
    isError: true,
  };
}

/** What a Reconnect reports once the server has been dialled again. */
export function reconnectedMessage(input: {
  serverName: string;
  config: McpServerConfig;
  inspection: McpServerInspection;
}): McpOutcomeMessage {
  const { serverName, config, inspection } = input;
  if (inspection.status === "connected") {
    if (inspection.toolsError) {
      const detail = inspection.error ? `: ${redactMcpText(inspection.error, config)}` : ".";
      return {
        text: `Reconnected to ${serverName}, but fetching tools failed${detail}`,
        isError: true,
      };
    }
    return { text: `Reconnected to ${serverName}.`, isError: false };
  }
  if (inspection.status === "needs-auth") {
    return {
      text: `${serverName} requires authentication. Use the 'Authenticate' option.`,
      isError: true,
    };
  }
  const detail = inspection.error ? `: ${redactMcpText(inspection.error, config)}` : ".";
  return { text: `Failed to reconnect to ${serverName}${detail}`, isError: true };
}

/** What a Reconnect reports when dialling the server again threw before it settled. */
export function reconnectErrorMessage(serverName: string, detail: string): McpOutcomeMessage {
  return { text: `Error reconnecting to ${serverName}: ${detail}`, isError: true };
}

/** A change to whether the server is used: enabling, disabling, or a project server's approval. */
export type McpServerChange = "enable" | "disable" | "approve" | "reject";

/** What a server change reports when it could not be saved. */
export function changeFailedMessage(
  change: McpServerChange,
  serverName: string,
  detail: string,
): McpOutcomeMessage {
  return { text: `Failed to ${change} MCP server "${serverName}": ${detail}`, isError: true };
}
