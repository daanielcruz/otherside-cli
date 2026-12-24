import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// After a stream idle timeout the retry loop marks the context (see
// transport/_infra/classify/retry.ts): the wedged socket still looks healthy
// to the pool, so reusing it stalls every retry. keepalive:false forces a
// fresh connection for the remaining attempts of that request.
export function connectionInit(ctx: RequestContext): { keepalive: false } | Record<never, never> {
  return ctx.freshConnection === true ? { keepalive: false } : {};
}

export function connectionHeaders(ctx: RequestContext): Record<string, string> {
  return ctx.freshConnection === true ? { Connection: "close" } : {};
}

/**
 * Connection options that keep an extra sign-in's requests on connections of
 * their own: the runtime pools connections by host and TLS options, and a
 * passphrase with no key splits the pool without changing the handshake. The
 * standard sign-in adds nothing, so its requests are sent as they are today.
 */
export function signInConnectionInit(provider: ProviderId, signIn: SessionSignIn): RequestInit {
  if (signIn.kind === "standard") return {};
  return {
    tls: { passphrase: `otherside-sign-in:${provider}:${signIn.entry.id}` },
  } as RequestInit;
}
