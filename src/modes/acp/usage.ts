import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import {
  type AccountUsage,
  accountUsage,
  refreshAccountUsage,
} from "@/engine/session/usage/account.ts";
import { usageHistory } from "@/engine/session/usage/history.ts";
import { performReset, USAGE_RESET_MESSAGES } from "@/engine/session/usage/resets.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { OpenSession, SessionInventory } from "@/modes/acp/session/index.ts";
import { parseParams } from "./protocol/errors.ts";
import { usageHistoryParams, usageParams, usageResetParams } from "./protocol/schema.ts";

export function readUsage(params: unknown, sessions: SessionInventory) {
  const { refresh, sessionId } = parseParams(usageParams, params ?? {});
  const session = sessionId === undefined ? null : signInRef(sessions.get(sessionId));
  return refresh ? refreshAccountUsage(session) : accountUsage(session);
}

function signInRef({ session }: OpenSession): SessionSignInRef {
  return { sessionId: session.id, cwd: session.storageCwd };
}

/**
 * The usage a client is told of: the standard sign-ins', and under `sessions`
 * the providers an open session uses an extra sign-in of, as that account.
 */
export async function usageUpdate(sessions: SessionInventory) {
  const bySession: Record<string, AccountUsage> = {};
  for (const opened of sessions.values()) {
    const extras = opened.session.signIns;
    if (Object.keys(extras).length === 0) continue;
    const { providers } = await accountUsage(signInRef(opened));
    bySession[opened.session.id] = { providers: providers.filter(({ id }) => id in extras) };
  }
  return {
    ...(await accountUsage()),
    ...(Object.keys(bySession).length > 0 ? { sessions: bySession } : {}),
  };
}

export function readUsageHistory(params: unknown) {
  const { since, until } = parseParams(usageHistoryParams, params);
  return usageHistory({ since: Date.parse(since), until: Date.parse(until) });
}

/** Spends one reset the person confirmed in the client; an unknown provider or offer spends nothing. */
export async function resetUsage(params: unknown) {
  const { provider, offer } = parseParams(usageResetParams, params);
  const result = isProviderId(provider)
    ? await performReset(provider, offer)
    : { outcome: "unavailable" as const, message: USAGE_RESET_MESSAGES.unavailable };
  return { ...result, usage: await accountUsage() };
}
