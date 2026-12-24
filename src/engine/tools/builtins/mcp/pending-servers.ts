import { hasPendingMcpServers, sessionServerStatuses } from "@/kernel/mcp/index.ts";
import { syncMcpTools } from "@/kernel/mcp/runtime/manager.ts";

/** Longest a search waits for servers that are still connecting, publication included. */
const PENDING_WAIT_LIMIT_MS = 5_000;
const PENDING_POLL_MS = 50;

/**
 * Waits until no session server is still connecting, then publishes what the
 * open connections offer so a search sees tools that arrived meanwhile. The
 * whole wait, publication included, ends at the limit or when `signal` aborts:
 * a publication queued behind a slower catalog change is left to finish on its
 * own. Returns false at once when nothing was connecting.
 */
export async function settlePendingServers(cwd: string, signal?: AbortSignal): Promise<boolean> {
  if (!hasPendingMcpServers()) return false;
  const deadline = Date.now() + PENDING_WAIT_LIMIT_MS;
  while (hasPendingMcpServers() && Date.now() < deadline && signal?.aborted !== true) {
    await pause(PENDING_POLL_MS, signal);
  }
  if (signal?.aborted === true || Date.now() >= deadline) return true;
  const publication = syncMcpTools(cwd).catch(() => {});
  await Promise.race([publication, pause(deadline - Date.now(), signal)]);
  return true;
}

/** Servers of the session still connecting, by name. */
export function connectingServerNames(): string[] {
  return sessionServerStatuses()
    .filter((entry) => entry.status === "pending")
    .map((entry) => entry.name);
}

/** Settles after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}
