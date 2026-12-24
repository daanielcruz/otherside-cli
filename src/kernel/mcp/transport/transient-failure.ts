import { McpHttpError } from "@/kernel/mcp/protocol/types.ts";
import { errnoCode } from "@/kernel/std/errno.ts";

/**
 * Socket-level failures: the network or the server's process moved, not its
 * configuration. Node reports errnos; Bun's fetch names its own codes.
 */
const NETWORK_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
  "ERR_SOCKET_CLOSED",
]);

/** Statuses a server answers with while it is down or restarting. */
const SERVER_FAILURE_STATUSES: ReadonlySet<number> = new Set([500, 502, 503, 504]);

/**
 * A failure that trying again later can fix: the network dropped, the server
 * was down or overloaded, or it did not answer in time. A refusal, a protocol
 * error or a bad configuration fails the same way every time.
 */
export function isTransientFailure(error: unknown): boolean {
  if (error instanceof McpHttpError) return SERVER_FAILURE_STATUSES.has(error.status);
  if (error instanceof Error && error.name === "TimeoutError") return true;
  const code = errnoCode(error);
  return code !== null && NETWORK_FAILURE_CODES.has(code);
}

/** Transient failures in a row after which a remote connection is taken as lost. */
const FAILURES_BEFORE_LOST = 3;

/**
 * The transient failures one connection has met in a row. A connection that
 * keeps failing that way is gone even if nothing told it so: closing it hands
 * it to whoever reconnects it.
 */
export class TransientFailureStreak {
  private count = 0;

  succeeded(): void {
    this.count = 0;
  }

  /** Records a failure; true once the streak says the connection is lost. */
  failed(error: unknown): boolean {
    if (!isTransientFailure(error)) {
      this.count = 0;
      return false;
    }
    this.count += 1;
    return this.count >= FAILURES_BEFORE_LOST;
  }
}
