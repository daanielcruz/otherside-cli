import { type SessionSignIn, signInAccount } from "@/engine/accounts/session-sign-in.ts";
import { parseModelId } from "@/engine/model/catalog.ts";

/**
 * Models Bedrock refused to this credential, for the rest of the process. The
 * record is kept per credential, so signing in with another one starts clean.
 */
const deniedByCredential = new Map<string, Set<string>>();

export function recordDeniedModel(model: string, signIn: SessionSignIn): void {
  const credential = signInAccount("anthropic", signIn);
  const denied = deniedByCredential.get(credential) ?? new Set<string>();
  denied.add(parseModelId(model).base);
  deniedByCredential.set(credential, denied);
}

export function bedrockModelAvailable(model: string, signIn: SessionSignIn | null): boolean {
  if (signIn === null) return true;
  const denied = deniedByCredential.get(signInAccount("anthropic", signIn));
  return !denied?.has(parseModelId(model).base);
}

export function forgetDeniedModels(): void {
  deniedByCredential.clear();
}
