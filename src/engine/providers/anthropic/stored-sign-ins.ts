import type { StoredSignIn } from "@/engine/contract/login.ts";
import {
  BEDROCK_SIGN_IN_GROUP,
  bedrockSignInSummary,
} from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import { anthropicLane } from "@/engine/providers/anthropic/lane.ts";
import { anthropicSignInOverride } from "@/engine/providers/anthropic/sign-in-override.ts";
import { maskEmail } from "@/kernel/std/text/mask.ts";
import {
  type AnthropicSignIn,
  credentialsSnapshot,
  selectAnthropicSignIn,
  storedAnthropicSignIns,
} from "@/kernel/storage/credentials.ts";

function signInLabel(signIn: AnthropicSignIn): string {
  if (signIn.lane === "bedrock") {
    return `${BEDROCK_SIGN_IN_GROUP} · ${bedrockSignInSummary(signIn.credential)}`;
  }
  if (signIn.lane === "api_key") return "Anthropic API key";
  const email = signIn.credential.accountEmail;
  return email ? `Anthropic account ${maskEmail(email)}` : "Anthropic account";
}

async function useSignIn(signIn: AnthropicSignIn): Promise<void> {
  const override = anthropicSignInOverride();
  if (override) throw new Error(override.message);
  await selectAnthropicSignIn(signIn.lane);
}

/** The Anthropic sign-ins held in storage, the one requests use marked; using another needs no new approval. */
export function anthropicStoredSignIns(): readonly StoredSignIn[] {
  const bundle = credentialsSnapshot();
  const bedrockInUse = anthropicLane(bundle) === "bedrock";
  return storedAnthropicSignIns(bundle).map((signIn) => ({
    id: signIn.lane,
    label: signInLabel(signIn),
    inUse: (signIn.lane === "bedrock") === bedrockInUse,
    use: () => useSignIn(signIn),
  }));
}
