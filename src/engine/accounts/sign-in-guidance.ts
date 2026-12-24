import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

/** What a user does to sign in to `provider` from the surface this process serves. */
export function signInGuidance(provider: ProviderId): string {
  const kind = getRuntimeKind();
  if (kind === "acp") {
    return `sign in to ${providerDisplayName(provider)} in your client's account settings`;
  }
  if (kind === "print" || kind === "piped") {
    return `run \`otherside\` and sign in with \`/login ${provider}\``;
  }
  return `run \`/login ${provider}\``;
}

/** The failure of a request to `provider` when nothing is signed in to it. */
export function notSignedInMessage(provider: ProviderId): string {
  return `not logged in to ${providerDisplayName(provider)} — ${signInGuidance(provider)}`;
}
