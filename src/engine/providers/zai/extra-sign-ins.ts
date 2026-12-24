import {
  createExtraSignInSupport,
  type ExtraSignInStore,
  type KindedSignIn,
} from "@/engine/accounts/extra-sign-in-support.ts";
import type { ExtraSignInSupport, SignInForm } from "@/engine/contract/login.ts";
import { zaiAccount } from "@/engine/providers/_shared/account-identity.ts";
import { API_KEY_FIELD } from "@/engine/providers/_shared/oauth/api-key.ts";
import { beginExtraLogin, isZaiCreds } from "@/engine/providers/zai/auth.ts";
import { maskEmail } from "@/kernel/std/text/mask.ts";
import type { ZaiCreds } from "@/kernel/storage/credentials.ts";

/** A Z.AI sign-in as an extra entry stores it: the ZCode sign-in, or a typed chat key. */
interface ZaiSignIn {
  kind: "oauth" | "api_key";
  credential: ZaiCreds;
}

function zaiSignInOf(entry: KindedSignIn): ZaiSignIn | null {
  const { kind, credential } = entry;
  if ((kind !== "oauth" && kind !== "api_key") || !isZaiCreds(credential)) return null;
  return { kind, credential };
}

function identityHint({ credential }: ZaiSignIn): string | undefined {
  if (credential.user?.email) return maskEmail(credential.user.email);
  return credential.apiKey ? `key ending ${credential.apiKey.slice(-4)}` : undefined;
}

function keyForm(store: ExtraSignInStore<ZaiSignIn>): SignInForm {
  return {
    method: "api_key",
    label: "Use an API key",
    fields: [API_KEY_FIELD],
    save: (values, signal) =>
      store({ kind: "api_key", credential: { apiKey: values.apiKey ?? "" } }, signal),
  };
}

/** The provider's extra sign-ins: other Z.AI accounts or keys. Requests carry no installation identity. */
export function zaiExtraSignIns(): ExtraSignInSupport {
  return createExtraSignInSupport<ZaiSignIn>({
    provider: "zai",
    kindLabels: { oauth: "ZCode", api_key: "API key" },
    addMethods: ["oauth", "api_key"],
    signInOf: zaiSignInOf,
    storedAs: (signIn) => signIn,
    accountKey: (signIn) => zaiAccount(signIn.credential),
    renewalAccount: (signIn) =>
      signIn.kind === "oauth" ? signIn.credential.user?.user_id : undefined,
    fingerprint: (signIn) => zaiAccount(signIn.credential),
    identityHint,
    standardSignIns: (bundle) => {
      const standard = bundle.zai;
      if (!standard) return [];
      return [{ kind: standard.zcodeJwtToken ? "oauth" : "api_key", credential: standard }];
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
    // No environment variable supplies a Z.AI sign-in.
    heldByEnvironment: () => false,
  });
}
