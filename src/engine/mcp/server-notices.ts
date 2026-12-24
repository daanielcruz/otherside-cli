import { refreshServerPrompts } from "@/engine/mcp/prompts.ts";
import { watchSessionConnections } from "@/kernel/mcp/client/registry.ts";
import {
  PROMPTS_CHANGED_NOTICE,
  RESOURCES_CHANGED_NOTICE,
  TOOLS_CHANGED_NOTICE,
} from "@/kernel/mcp/protocol/constants.ts";
import { watchInboundNotice } from "@/kernel/mcp/protocol/inbound.ts";
import { syncMcpTools } from "@/kernel/mcp/runtime/manager.ts";

/**
 * What a server tells us, unasked: by a notice that what it offers changed, or
 * by coming up or going away.
 *
 * A client that ignores either goes on offering a catalog that no longer
 * exists — the model then calls a tool the server dropped, or never learns of
 * one a server that connected late offers. It does not matter which path opened
 * or ended the connection: the session start, the /mcp panel, a tool call, or
 * the server itself.
 */

/**
 * Starts listening. Returns a teardown.
 *
 * Several changes at once collapse into one re-read: the re-read covers every
 * open connection anyway, so running it per change would only repeat the work.
 */
export function watchServerNotices(cwd: () => string, settleMs = SETTLE_MS): () => void {
  let settle: ReturnType<typeof setTimeout> | undefined;
  const scheduleRefresh = (): void => {
    if (settle !== undefined) clearTimeout(settle);
    settle = setTimeout(() => {
      settle = undefined;
      void syncMcpTools(cwd())
        .then(() => refreshServerPrompts())
        .catch(() => {});
    }, settleMs);
    settle.unref?.();
  };

  const stops = [
    ...[TOOLS_CHANGED_NOTICE, RESOURCES_CHANGED_NOTICE, PROMPTS_CHANGED_NOTICE].map((method) =>
      watchInboundNotice(method, scheduleRefresh),
    ),
    watchSessionConnections(scheduleRefresh),
  ];

  return () => {
    for (const stop of stops) stop();
    if (settle !== undefined) clearTimeout(settle);
    settle = undefined;
  };
}

/** How long changes are gathered before the catalog is re-read. */
const SETTLE_MS = 250;
