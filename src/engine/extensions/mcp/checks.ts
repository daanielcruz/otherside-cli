import { createHash } from "node:crypto";
import type {
  McpAuthChallenge,
  McpServerConfig,
  McpToolInfo,
} from "@/kernel/mcp/protocol/types.ts";

/** What one check of a server found. Every message is already scrubbed of the server's secrets. */
export type McpCheckResult =
  | { kind: "connected"; tools: McpToolInfo[]; toolsError?: string; instructions?: string }
  | { kind: "needs-auth"; message: string; challenge: McpAuthChallenge }
  | { kind: "failed"; message: string };

export interface McpCheckRecord {
  result: McpCheckResult;
  at: Date;
}

export function definitionDigest(config: McpServerConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}

/**
 * The checks one connection made, by row. A record answers only for the definition it checked:
 * once the definition changes, the row reads as not checked again.
 */
export class McpCheckBook {
  private readonly records = new Map<string, McpCheckRecord & { digest: string }>();

  record(rowId: string, config: McpServerConfig, result: McpCheckResult, at: Date): void {
    this.records.set(rowId, { result, at, digest: definitionDigest(config) });
  }

  last(rowId: string, config: McpServerConfig): McpCheckRecord | undefined {
    const record = this.records.get(rowId);
    return record?.digest === definitionDigest(config) ? record : undefined;
  }

  /** What the row's last check found no longer holds, as after its sign-in was removed. */
  forget(rowId: string): void {
    this.records.delete(rowId);
  }
}
