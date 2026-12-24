import { randomUUID } from "node:crypto";
import { dropClientsForNamespace } from "@/kernel/mcp/client/registry.ts";
import { inspectServer, MCP_HEALTH_TOOLS_TIMEOUT_MS } from "@/kernel/mcp/index.ts";
import type { McpServerConfig, McpServerInspection } from "@/kernel/mcp/protocol/types.ts";
import type { McpCheckResult } from "./checks.ts";

/** Where a local server runs when its definition names no folder: the request's, else the home's. */
function placed(config: McpServerConfig, directory: string): McpServerConfig {
  return config.type === "stdio" ? { ...config, cwd: config.cwd ?? directory } : config;
}

/** The health check's answer, as a row records it. */
function asCheckResult(inspection: McpServerInspection): McpCheckResult {
  const message = inspection.error ?? "";
  if (inspection.status === "needs-auth" && inspection.authChallenge)
    return { kind: "needs-auth", message, challenge: inspection.authChallenge };
  if (inspection.status !== "connected") return { kind: "failed", message };
  const described = inspection.instructions ? { instructions: inspection.instructions } : {};
  return {
    kind: "connected",
    tools: inspection.tools,
    ...(inspection.toolsError ? { toolsError: message } : {}),
    ...described,
  };
}

/**
 * Runs the health check `otherside mcp list` runs, under a name space of its own in the
 * connection registry: a conversation's connections are never reused, dropped or redialed by
 * it, and nothing it opens stays open. One check may run on several servers at once.
 */
export class McpServerCheck {
  private readonly namespace = `extensions:${randomUUID()}`;

  async run(
    name: string,
    config: McpServerConfig,
    directory: string,
    listing: () => void,
  ): Promise<McpCheckResult> {
    const namespace = `${this.namespace}:${randomUUID()}`;
    try {
      return asCheckResult(
        await inspectServer(name, placed(config, directory), {
          namespace,
          toolsTimeoutMs: MCP_HEALTH_TOOLS_TIMEOUT_MS,
          onConnected: listing,
        }),
      );
    } finally {
      await dropClientsForNamespace(namespace);
    }
  }

  /** Closes whatever the check has open, which ends every server check in progress. */
  stop(): Promise<void> {
    return dropClientsForNamespace(this.namespace);
  }
}

/** The sentence a finished check of one server ends with. */
export function checkSentence(name: string, result: McpCheckResult): string {
  if (result.kind === "needs-auth") return `${name} needs sign-in.`;
  if (result.kind === "failed") return result.message;
  if (result.toolsError) return result.toolsError;
  const count = result.tools.length;
  if (count === 0) return "Connected, no tools.";
  return `Connected: ${count} tool${count === 1 ? "" : "s"}.`;
}

/** The sentence a check of several servers ends with. */
export function checkAllSentence(results: McpCheckResult[]): string {
  const connected = results.filter((result) => result.kind === "connected").length;
  const signIn = results.filter((result) => result.kind === "needs-auth").length;
  const failed = results.filter((result) => result.kind === "failed").length;
  return `${connected} connected, ${signIn} need sign-in, ${failed} failed.`;
}
