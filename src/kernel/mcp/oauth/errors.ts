import { redactMcpText } from "@/kernel/mcp/display.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { recordsForServer } from "./token-store.ts";

/**
 * An MCP error as it may be shown or kept: every client secret, access token and
 * refresh token the server's sign-ins hold, and the secrets in its configuration,
 * are scrubbed, whichever of them a server echoed back.
 */
export function describeMcpError(
  serverName: string,
  error: unknown,
  config?: McpServerConfig,
): string {
  let message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "MCP request failed";
  const secrets = recordsForServer(serverName).flatMap((record) => [
    record.client?.clientSecret,
    record.token?.accessToken,
    record.token?.refreshToken,
  ]);
  secrets.push(process.env.MCP_CLIENT_SECRET);
  const values = [...new Set(secrets)].filter((value): value is string => !!value);
  for (const secret of values.sort((first, second) => second.length - first.length)) {
    message = message.replaceAll(secret, "[REDACTED]");
  }
  return redactMcpText(message, config);
}
