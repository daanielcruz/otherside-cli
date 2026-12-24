import {
  createExtraSignInSupport,
  type ExtraSignInStore,
  type KindedSignIn,
} from "@/engine/accounts/extra-sign-in-support.ts";
import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { ExtraSignInSupport, SignInForm } from "@/engine/contract/login.ts";
import {
  anthropicAccountKey,
  anthropicSignInFingerprint,
} from "@/engine/providers/_shared/account-identity.ts";
import { anthropicApiKeyFormStoringTo, beginLogin } from "@/engine/providers/anthropic/auth.ts";
import {
  bedrockFormValues,
  bedrockSignInForms,
  bedrockSignInSummary,
} from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import { freshDeviceId } from "@/engine/providers/anthropic/metadata.ts";
import { anthropicHeldByEnvironment } from "@/engine/providers/anthropic/sign-in-override.ts";
import { maskEmail } from "@/kernel/std/text/mask.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  type AnthropicLane,
  type AnthropicSignIn,
  type BedrockCredential,
  credentialsSnapshot,
  isAnthropicOAuthCredential,
  storedAnthropicSignIns,
} from "@/kernel/storage/credentials.ts";

const PROVIDER = "anthropic";

const KIND_LABELS: Record<AnthropicLane, string> = {
  oauth: "Subscription",
  api_key: "API key",
  bedrock: "Amazon Bedrock",
};

const BEDROCK_METHODS = ["bedrock_sso", "bedrock_api_key", "bedrock_access_key"] as const;

function isBedrockCredential(credential: unknown): credential is BedrockCredential {
  return isRecord(credential) && typeof credential.region === "string";
}

/** The entry as the sign-in it stores, or null when its credential does not have its kind's shape. */
export function anthropicExtraSignIn(entry: KindedSignIn): AnthropicSignIn | null {
  const { kind, credential } = entry;
  if (kind === "oauth" && isAnthropicOAuthCredential(credential))
    return { lane: "oauth", credential };
  if (kind === "api_key" && isRecord(credential) && typeof credential.apiKey === "string")
    return {
      lane: "api_key",
      credential: {
        apiKey: credential.apiKey,
        ...(typeof credential.workspaceId === "string"
          ? { workspaceId: credential.workspaceId }
          : {}),
      },
    };
  if (kind === "bedrock" && isBedrockCredential(credential)) return { lane: "bedrock", credential };
  return null;
}

function identityHint(signIn: AnthropicSignIn): string | undefined {
  if (signIn.lane === "oauth") {
    const email = signIn.credential.accountEmail;
    return email ? maskEmail(email) : undefined;
  }
  if (signIn.lane === "api_key") return `key ending ${signIn.credential.apiKey.slice(-4)}`;
  return bedrockSignInSummary(signIn.credential);
}

/** The forms of a new entry, or of `current`'s lane for an entry signed in to again. */
function formsFor(
  store: ExtraSignInStore<AnthropicSignIn>,
  current: AnthropicSignIn | null,
): SignInForm[] {
  const lanes: readonly AnthropicLane[] = current ? [current.lane] : ["api_key", "bedrock"];
  const forms: SignInForm[] = [];
  if (lanes.includes("api_key"))
    forms.push(
      anthropicApiKeyFormStoringTo((credential, signal) =>
        store({ lane: "api_key", credential }, signal),
      ),
    );
  if (lanes.includes("bedrock")) {
    const defaults = current?.lane === "bedrock" ? bedrockFormValues(current.credential) : {};
    forms.push(
      ...bedrockSignInForms(
        (credential, signal) => store({ lane: "bedrock", credential }, signal),
        async () => defaults,
      ),
    );
  }
  return forms;
}

/**
 * The provider's extra sign-ins. `modelAvailable` answers for one entry through
 * its own lane; it is handed in so this module never reaches the transports.
 */
export function anthropicExtraSignIns(
  modelAvailable: (signIn: SessionSignIn, model: string) => boolean,
): ExtraSignInSupport {
  return createExtraSignInSupport<AnthropicSignIn>({
    provider: PROVIDER,
    kindLabels: KIND_LABELS,
    addMethods: ["oauth", "api_key", ...BEDROCK_METHODS],
    signInOf: anthropicExtraSignIn,
    storedAs: (signIn) => ({ kind: signIn.lane, credential: signIn.credential }),
    accountKey: anthropicAccountKey,
    renewalAccount: (signIn) =>
      signIn.lane === "oauth" ? anthropicAccountKey(signIn) || undefined : undefined,
    fingerprint: anthropicSignInFingerprint,
    identityHint,
    standardSignIns: storedAnthropicSignIns,
    freshInstall: () => ({ deviceId: freshDeviceId() }),
    forms: formsFor,
    browser: {
      kind: "oauth",
      begin: (_install, store, signal) =>
        beginLogin(signal, (credential, storeSignal) =>
          store({ lane: "oauth", credential }, storeSignal),
        ),
    },
    heldByEnvironment: () => anthropicHeldByEnvironment(credentialsSnapshot()),
    modelAvailable,
  });
}
