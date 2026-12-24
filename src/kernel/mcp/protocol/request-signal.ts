import { effectiveMcpTimeoutMs } from "@/kernel/mcp/protocol/constants.ts";
import type { McpClient } from "@/kernel/mcp/protocol/types.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";

/** Deadline alone, or deadline raced against a turn-owned signal. */
export function mcpRequestSignal(signal?: AbortSignal, timeoutMs?: number): AbortSignal {
  const timeout = AbortSignal.timeout(effectiveMcpTimeoutMs(timeoutMs));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** A request this side stopped waiting for while the server may still be working on it. */
export interface AbandonedRequest {
  id: number;
  method: string;
  reason: string;
}

/**
 * Tells the server to stop work on a request this side gave up on; dropping the
 * id locally leaves the server running it to the end. `initialize` is never
 * cancelled, as the protocol forbids it.
 */
export function announceCancelled(
  client: Pick<McpClient, "announce">,
  request: AbandonedRequest,
): void {
  if (request.method === "initialize") return;
  client.announce("notifications/cancelled", { requestId: request.id, reason: request.reason });
}

/**
 * Rejects a pending stdio/sse id when the turn signal fires. The caller must
 * already have refused a pre-aborted signal; this only attaches. Returns a
 * cleanup that drops the listener after the request settles on its own.
 */
export function rejectPendingOnAbort(
  signal: AbortSignal | undefined,
  reject: (error: Error) => void,
): () => void {
  if (!signal) return () => {};
  const onAbort = (): void => reject(new AbortError());
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}
