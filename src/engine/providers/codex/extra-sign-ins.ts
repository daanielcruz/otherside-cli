import {
  createExtraSignInSupport,
  type ExtraSignInStore,
  type KindedSignIn,
} from "@/engine/accounts/extra-sign-in-support.ts";
import type { ExtraSignInSupport, SignInForm } from "@/engine/contract/login.ts";
import { codexAccount } from "@/engine/providers/_shared/account-identity.ts";
import {
  beginExtraLogin,
  freshCodexInstall,
  isCodexTokens,
  parseJwtEmail,
} from "@/engine/providers/codex/auth.ts";
import {
  type CodexLane,
  codexApiKeyOf,
  codexSignInModelAvailable,
} from "@/engine/providers/codex/lane.ts";
import { codexApiKeyFormStoringTo } from "@/engine/providers/codex/platform/sign-in.ts";
import { maskEmail } from "@/kernel/std/text/mask.ts";
import type { CodexApiKeyCreds, CodexTokens } from "@/kernel/storage/credentials.ts";

/** A Codex sign-in as an extra entry stores it: a ChatGPT browser sign-in or a Platform key. */
type CodexSignIn =
  | { kind: "oauth"; credential: CodexTokens }
  | { kind: "api_key"; credential: CodexApiKeyCreds };

const KIND_LABELS: Record<CodexLane, string> = { oauth: "ChatGPT", api_key: "API key" };

function codexSignInOf(entry: KindedSignIn): CodexSignIn | null {
  if (entry.kind === "oauth" && isCodexTokens(entry.credential))
    return { kind: "oauth", credential: entry.credential };
  const key = entry.kind === "api_key" ? codexApiKeyOf(entry.credential) : null;
  return key ? { kind: "api_key", credential: key } : null;
}

/** What tells two sign-ins apart: the ChatGPT account, or a digest of the key; empty when tokens name none. */
function accountOf(signIn: CodexSignIn): string {
  return codexAccount(signIn.credential);
}

function identityHint(signIn: CodexSignIn): string | undefined {
  if (signIn.kind === "api_key") return `key ending ${signIn.credential.apiKey.slice(-4)}`;
  const email = signIn.credential.idToken ? parseJwtEmail(signIn.credential.idToken) : null;
  return email ? maskEmail(email) : undefined;
}

/** The key form of a new entry or of a key entry signed in to again; a ChatGPT entry renews in the browser. */
function formsFor(store: ExtraSignInStore<CodexSignIn>, current: CodexSignIn | null): SignInForm[] {
  if (current?.kind === "oauth") return [];
  return [
    codexApiKeyFormStoringTo((credential, signal) =>
      store({ kind: "api_key", credential }, signal),
    ),
  ];
}

function standardSignIns(credential: unknown): CodexSignIn[] {
  const signIn = codexSignInOf({
    kind: codexApiKeyOf(credential) ? "api_key" : "oauth",
    credential,
  });
  return signIn ? [signIn] : [];
}

/** The provider's extra sign-ins: other ChatGPT accounts and other Platform keys, each its own installation. */
export function codexExtraSignIns(): ExtraSignInSupport {
  return createExtraSignInSupport<CodexSignIn>({
    provider: "codex",
    kindLabels: KIND_LABELS,
    addMethods: ["oauth", "api_key"],
    signInOf: codexSignInOf,
    storedAs: (signIn) => signIn,
    accountKey: accountOf,
    renewalAccount: (signIn) =>
      signIn.kind === "oauth" ? accountOf(signIn) || undefined : undefined,
    fingerprint: accountOf,
    identityHint,
    standardSignIns: (bundle) => standardSignIns(bundle.codex),
    freshInstall: freshCodexInstall,
    forms: formsFor,
    browser: {
      kind: "oauth",
      begin: (install, store, signal) =>
        beginExtraLogin(
          install,
          (credential, storeSignal) => store({ kind: "oauth", credential }, storeSignal),
          signal,
        ),
    },
    // No environment variable supplies a Codex sign-in.
    heldByEnvironment: () => false,
    modelAvailable: codexSignInModelAvailable,
  });
}
