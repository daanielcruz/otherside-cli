import {
  isSessionSignInStop,
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
  SessionSignInStop,
  STANDARD_SIGN_IN,
} from "@/engine/accounts/session-sign-in.ts";
import { anthropicExtraSignIn } from "@/engine/providers/anthropic/extra-sign-ins.ts";
import {
  type AnthropicSignIn,
  credentialsSnapshot,
  resolveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";

export type { SessionSignIn };
export { STANDARD_SIGN_IN };

/** The sign-in that signs a request a session causes on Anthropic; no session is the standard one. */
export function anthropicSignInFor(ref: SessionSignInRef | null | undefined): SessionSignIn {
  return resolveSessionSignIn(ref, "anthropic");
}

/**
 * The sign-in a question that sends nothing is answered for (which lane, which
 * models): null when the session's sign-in can no longer be used, whose request
 * then stops when it reads its credential.
 */
export function anthropicSignInForQuestion(
  ref: SessionSignInRef | null | undefined,
): SessionSignIn | null {
  try {
    return anthropicSignInFor(ref);
  } catch (error) {
    if (isSessionSignInStop(error)) return null;
    throw error;
  }
}

/**
 * The credential a sign-in signs with and its lane: the standard sign-in as
 * storage and the environment resolve it today, or the entry's own. Null only
 * for a standard sign-in that is signed out.
 */
export function anthropicCredentialOf(signIn: SessionSignIn): AnthropicSignIn | null {
  if (signIn.kind === "standard") return resolveAnthropicSignIn(credentialsSnapshot());
  const credential = anthropicExtraSignIn(signIn.entry);
  if (!credential) throw new SessionSignInStop("gone", "anthropic", signIn.entry.id);
  return credential;
}
