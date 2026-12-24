import {
  createExtraSignInSupport,
  type KindedSignIn,
} from "@/engine/accounts/extra-sign-in-support.ts";
import type { ExtraSignInSupport } from "@/engine/contract/login.ts";
import { beginExtraLogin, isXaiTokens } from "@/engine/providers/xai/auth.ts";
import type { XaiTokens } from "@/kernel/storage/credentials.ts";

/** An xAI sign-in as an extra entry stores it: always the device sign-in. */
interface XaiSignIn {
  kind: "oauth";
  credential: XaiTokens;
}

function xaiSignInOf(entry: KindedSignIn): XaiSignIn | null {
  return entry.kind === "oauth" && isXaiTokens(entry.credential)
    ? { kind: "oauth", credential: entry.credential }
    : null;
}

/** The xAI account a sign-in names; empty when its tokens name none. */
function accountOf(signIn: XaiSignIn): string {
  return signIn.credential.accountId ?? "";
}

/** The provider's extra sign-ins: other xAI accounts. Requests carry no installation identity. */
export function xaiExtraSignIns(): ExtraSignInSupport {
  return createExtraSignInSupport<XaiSignIn>({
    provider: "xai",
    kindLabels: { oauth: "SuperGrok" },
    addMethods: ["oauth"],
    signInOf: xaiSignInOf,
    storedAs: (signIn) => signIn,
    accountKey: accountOf,
    renewalAccount: (signIn) => accountOf(signIn) || undefined,
    fingerprint: accountOf,
    // The device sign-in returns no address to show.
    identityHint: () => undefined,
    standardSignIns: (bundle) => (bundle.xai ? [{ kind: "oauth", credential: bundle.xai }] : []),
    freshInstall: () => ({}),
    forms: () => [],
    browser: {
      kind: "oauth",
      begin: (_install, store, signal) =>
        beginExtraLogin(
          (credential, storeSignal) => store({ kind: "oauth", credential }, storeSignal),
          signal,
        ),
    },
    // No environment variable supplies an xAI sign-in.
    heldByEnvironment: () => false,
  });
}
