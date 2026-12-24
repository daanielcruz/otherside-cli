import { sessionQuotaAccount } from "@/engine/accounts/quota-account.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { confirmProviderQuota } from "@/engine/session/usage/provider-routeability.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

interface QuotaRefusal {
  provider: ProviderId;
  session: SessionSignInRef | undefined;
}

type QuotaRefusals = Map<string, QuotaRefusal>;

/** The accounts the launch decision under way refused for quota; null outside a decision. */
let quotaRefusals: QuotaRefusals | null = null;

/** Every launch refusal for quota names its account here, so the decision can be re-made on a fresh read. */
export function noteQuotaRefusal(provider: ProviderId, session?: SessionSignInRef): void {
  quotaRefusals?.set(sessionQuotaAccount(session, provider).id, { provider, session });
}

/**
 * Makes a launch decision whose quota refusals rest on a fresh usage read. The
 * quota state a gate reads may be a snapshot that hours of failed reads left
 * behind; when the decision refuses an account for quota, that account's usage
 * is read once more and the decision is made again on the result. `decide` must
 * be synchronous: a refusal noted after it returns belongs to no decision. The
 * read is waited for within one usage read's bound and while `signal` (the
 * launch's own) holds; past either, the decision is made on the cached state.
 */
export async function decideLaunchOnFreshQuota<T>(
  decide: () => T,
  signal?: AbortSignal,
): Promise<T> {
  const refused: QuotaRefusals = new Map();
  const decision = decideNotingRefusals(decide, refused);
  if (refused.size === 0) return decision;
  await Promise.all(
    [...refused.values()].map(({ provider, session }) =>
      confirmProviderQuota(provider, session, signal),
    ),
  );
  return decide();
}

function decideNotingRefusals<T>(decide: () => T, refused: QuotaRefusals): T {
  const outer = quotaRefusals;
  quotaRefusals = refused;
  try {
    return decide();
  } finally {
    quotaRefusals = outer;
  }
}
