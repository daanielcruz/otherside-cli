import { requireUsableExtraSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { SessionSetup } from "@/modes/acp/protocol/schema.ts";
import { defaultSessionRoute } from "./broker.ts";
import { refusedAsInvalidParams, resolveRoute, signedInRoute } from "./selection.ts";

export interface SessionStart {
  route: ProviderModelRoute;
}

/**
 * The sign-ins a session starts with: `origin`'s (a fork's source), and the
 * extra sign-in the client named for the provider it starts on, or `standard`.
 * A name that is not stored, an entry that cannot be used and a held provider
 * are refused.
 */
export function startSignIns(
  provider: ProviderId,
  requested: string | undefined,
  origin: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const signIns = { ...origin };
  if (requested === undefined) return signIns;
  if (requested === "standard") {
    delete signIns[provider];
    return signIns;
  }
  refusedAsInvalidParams(() => requireUsableExtraSignIn(provider, requested));
  signIns[provider] = requested;
  return signIns;
}

/** The route a new session starts on: the one the client names, else the default. */
export async function newSessionStart(
  config: UserConfig,
  setup: SessionSetup,
): Promise<SessionStart & { signIns: Record<string, string> }> {
  const named = setup._meta?.["otherside/model"];
  const requested = setup._meta?.["otherside/signIn"];
  if (named !== undefined) {
    const signIns = startSignIns(resolveRoute(named).provider, requested);
    return { route: await signedInRoute(named, signIns), signIns };
  }
  const route = defaultSessionRoute(config);
  return { route, signIns: requested === undefined ? {} : startSignIns(route.provider, requested) };
}
