import type { OAuthSignOut } from "@/kernel/mcp/oauth/revocation.ts";

/** A result reported to the person: one sentence, and whether it reads as a failure. */
export interface McpOutcomeMessage {
  text: string;
  isError: boolean;
}

/** What signing out of a server reports: where the sign-in was removed. */
export function clearedAuthenticationMessage(
  serverName: string,
  outcome: OAuthSignOut,
): McpOutcomeMessage {
  switch (outcome) {
    case "revoked":
      return {
        text: `Signed out of ${serverName} on the server and removed its authentication here.`,
        isError: false,
      };
    case "local":
      return {
        text: `Authentication cleared for ${serverName}.`,
        isError: false,
      };
    case "revocation-failed":
      return {
        text: `Authentication for ${serverName} removed from this computer, but signing out on the server failed.`,
        isError: true,
      };
  }
}
