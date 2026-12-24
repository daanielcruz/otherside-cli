import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

/** Routes that serve Claude on the full Messages wire: tool search, mid-conversation system turns, tool references. */
const CLAUDE_MESSAGES_ROUTES: ReadonlySet<ProviderId> = new Set(["anthropic"]);

export function isClaudeMessagesRoute(provider: ProviderId | undefined): boolean {
  if (!provider) return false;
  return CLAUDE_MESSAGES_ROUTES.has(provider);
}
