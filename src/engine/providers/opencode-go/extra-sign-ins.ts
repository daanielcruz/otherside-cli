import {
  createExtraSignInSupport,
  type ExtraSignInStore,
  type KindedSignIn,
} from "@/engine/accounts/extra-sign-in-support.ts";
import type { ExtraSignInSupport, SignInForm } from "@/engine/contract/login.ts";
import { openCodeGoAccount } from "@/engine/providers/_shared/account-identity.ts";
import {
  beginExtraLogin,
  envApiKey,
  opencodeGoApiKeyFormStoringTo,
} from "@/engine/providers/opencode-go/auth.ts";
import { maskEmail } from "@/kernel/std/text/mask.ts";
import {
  isOpenCodeGoApiKeyCredential,
  isOpenCodeGoOAuthCredential,
  type OpenCodeGoCredential,
} from "@/kernel/storage/credentials.ts";

interface OpenCodeGoSignIn {
  kind: "oauth" | "api_key";
  credential: OpenCodeGoCredential;
}

function openCodeGoSignInOf(entry: KindedSignIn): OpenCodeGoSignIn | null {
  const { kind, credential } = entry;
  if (kind === "oauth" && isOpenCodeGoOAuthCredential(credential)) {
    return { kind, credential };
  }
  if (kind === "api_key" && isOpenCodeGoApiKeyCredential(credential)) {
    return { kind, credential };
  }
  return null;
}

function identityHint({ credential }: OpenCodeGoSignIn): string | undefined {
  if (isOpenCodeGoApiKeyCredential(credential)) {
    return `key ending ${credential.apiKey.slice(-4)}`;
  }
  const email = credential.accountEmail ? maskEmail(credential.accountEmail) : undefined;
  const org = credential.orgName?.trim() || undefined;
  if (email && org) return `${email} · ${org}`;
  return email ?? org;
}

function keyForm(store: ExtraSignInStore<OpenCodeGoSignIn>): SignInForm {
  return opencodeGoApiKeyFormStoringTo((apiKey, signal) =>
    store({ kind: "api_key", credential: { apiKey } }, signal),
  );
}

/** Extra OpenCode Go sign-ins: additional console OAuth workspaces or API keys. */
export function openCodeGoExtraSignIns(): ExtraSignInSupport {
  return createExtraSignInSupport<OpenCodeGoSignIn>({
    provider: "opencode-go",
    kindLabels: { oauth: "OAuth", api_key: "API key" },
    addMethods: ["oauth", "api_key"],
    signInOf: openCodeGoSignInOf,
    storedAs: (signIn) => signIn,
    accountKey: (signIn) => openCodeGoAccount(signIn.credential),
    renewalAccount: (signIn) =>
      signIn.kind === "oauth" ? openCodeGoAccount(signIn.credential) || undefined : undefined,
    fingerprint: (signIn) => openCodeGoAccount(signIn.credential),
    identityHint,
    standardSignIns: (bundle) => {
      const standard = bundle["opencode-go"];
      if (!standard) return [];
      if (isOpenCodeGoOAuthCredential(standard)) return [{ kind: "oauth", credential: standard }];
      if (isOpenCodeGoApiKeyCredential(standard))
        return [{ kind: "api_key", credential: standard }];
      return [];
    },
    freshInstall: () => ({}),
    forms: (store, current) =>
      current === null || current.kind === "api_key" ? [keyForm(store)] : [],
    browser: {
      kind: "oauth",
      begin: (_install, store, signal) =>
        beginExtraLogin(
          (credential, storeSignal) => store({ kind: "oauth", credential }, storeSignal),
          signal,
        ),
    },
    heldByEnvironment: () => envApiKey() !== null,
  });
}
