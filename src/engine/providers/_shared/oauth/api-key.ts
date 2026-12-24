import {
  createExtraSignInSupport,
  type ExtraSignInStore,
  type KindedSignIn,
} from "@/engine/accounts/extra-sign-in-support.ts";
import {
  resolveSessionSignIn,
  type SessionSignIn,
  type SessionSignInRef,
  SessionSignInStop,
  STANDARD_SIGN_IN,
} from "@/engine/accounts/session-sign-in.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import type { ExtraSignInSupport, SignInField, SignInForm } from "@/engine/contract/login.ts";
import type { AuthCredentials, AuthStrategy } from "@/engine/contract/types.ts";
import { apiKeyFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { loadFor, type ProviderSlug, saveFor } from "@/kernel/storage/credentials.ts";

/** A provider whose credential is stored under its own id. */
type ApiKeyProvider = Extract<ProviderSlug, ProviderId>;

export interface ApiKeyAuthSpec {
  /** The store key this credential is saved under; a credential-less provider has none. */
  providerId: ApiKeyProvider;
  label: string;
  envCanonical: string;
  envVendor: string;
  captureExtra?: (apiKey: string) => Promise<void>;
}

/** The key a request signs with and the connection options that keep its sign-in's connections apart. */
export interface ApiKeySigning {
  signIn: SessionSignIn;
  apiKey: string;
  connection: RequestInit;
}

export interface ApiKeyAuthHelpers {
  envApiKey(): string | null;
  /** The key a sign-in signs with: the standard one as the environment and storage give it, or an entry's own. */
  currentApiKey(signIn?: SessionSignIn): Promise<string>;
  /** How a request a session causes signs: with the session's sign-in of the provider. */
  requestSigning(ref: SessionSignInRef | null | undefined): Promise<ApiKeySigning>;
  loginWithKey(apiKey: string): Promise<{ apiKey: string }>;
  Auth: AuthStrategy;
  /** Extra sign-ins of the provider: other keys, each kept apart from the standard one. */
  extraSignIns(): ExtraSignInSupport;
}

/** An API key as an extra entry stores it. */
interface ApiKeySignIn {
  kind: "api_key";
  credential: { apiKey: string };
}

function apiKeySignInOf(entry: KindedSignIn): ApiKeySignIn | null {
  const { kind, credential } = entry;
  return kind === "api_key" && isRecord(credential) && typeof credential.apiKey === "string"
    ? { kind, credential: { apiKey: credential.apiKey } }
    : null;
}

function apiKeyHint(apiKey: string): string {
  return `key ending ${apiKey.slice(-4)}`;
}

export function makeApiKeyAuth(spec: ApiKeyAuthSpec): ApiKeyAuthHelpers {
  const envApiKey = (): string | null => {
    const c = process.env[spec.envCanonical]?.trim();
    if (c) return c;
    const v = process.env[spec.envVendor]?.trim();
    if (v) return v;
    return null;
  };

  const currentApiKey = async (signIn: SessionSignIn = STANDARD_SIGN_IN): Promise<string> => {
    if (signIn.kind === "extra") {
      const own = apiKeySignInOf(signIn.entry);
      if (!own) throw new SessionSignInStop("gone", spec.providerId, signIn.entry.id);
      return own.credential.apiKey;
    }
    const env = envApiKey();
    if (env) return env;
    const creds = (await loadFor(spec.providerId)) as { apiKey?: string } | null;
    if (!creds?.apiKey) {
      throw new Error(
        `no ${spec.label} API key found — set $${spec.envCanonical} or ${signInGuidance(spec.providerId)}`,
      );
    }
    return creds.apiKey;
  };

  const loginWithKey = async (apiKey: string): Promise<{ apiKey: string }> => {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new Error(`empty ${spec.label} API key rejected`);
    }
    const creds = { apiKey: trimmed };
    await saveFor(spec.providerId, creds);
    if (spec.captureExtra) await spec.captureExtra(trimmed);
    return creds;
  };

  const Auth: AuthStrategy = {
    async load(): Promise<AuthCredentials | null> {
      const env = envApiKey();
      if (env) return { kind: "api_key", raw: { apiKey: env } };
      const creds = await loadFor(spec.providerId);
      if (!creds) return null;
      return { kind: "api_key", raw: creds };
    },
    async refresh(creds: AuthCredentials): Promise<AuthCredentials> {
      return creds;
    },
    isExpired(_creds: AuthCredentials): boolean {
      return false;
    },
  };

  const requestSigning = async (
    ref: SessionSignInRef | null | undefined,
  ): Promise<ApiKeySigning> => {
    const signIn = resolveSessionSignIn(ref, spec.providerId);
    return {
      signIn,
      apiKey: await currentApiKey(signIn),
      connection: signInConnectionInit(spec.providerId, signIn),
    };
  };

  const extraSignIns = (): ExtraSignInSupport =>
    createExtraSignInSupport<ApiKeySignIn>({
      provider: spec.providerId,
      kindLabels: { api_key: "API key" },
      addMethods: ["api_key"],
      signInOf: apiKeySignInOf,
      storedAs: (signIn) => signIn,
      accountKey: (signIn) => apiKeyFingerprint(signIn.credential.apiKey),
      renewalAccount: () => undefined,
      fingerprint: (signIn) => apiKeyFingerprint(signIn.credential.apiKey),
      identityHint: (signIn) => apiKeyHint(signIn.credential.apiKey),
      standardSignIns: (bundle) => {
        const stored = apiKeySignInOf({ kind: "api_key", credential: bundle[spec.providerId] });
        return stored ? [stored] : [];
      },
      // The provider's requests carry no installation identity, so an entry has none either.
      freshInstall: () => ({}),
      forms: (store: ExtraSignInStore<ApiKeySignIn>) => [
        apiKeyFormStoringTo((apiKey, signal) =>
          store({ kind: "api_key", credential: { apiKey } }, signal),
        ),
      ],
      heldByEnvironment: () => envApiKey() !== null,
    });

  return { envApiKey, currentApiKey, requestSigning, loginWithKey, Auth, extraSignIns };
}

export const API_KEY_FIELD: SignInField = {
  id: "apiKey",
  label: "API key",
  secret: true,
  optional: false,
};

/** The form of a credential that is one API key, storing what it accepts through `store`. */
function apiKeyFormStoringTo(
  store: (apiKey: string, signal?: AbortSignal) => Promise<void>,
): SignInForm {
  return {
    method: "api_key",
    label: "Use an API key",
    fields: [API_KEY_FIELD],
    save: (values, signal) => store(values.apiKey ?? "", signal),
  };
}

/** The sign-in form of a provider whose whole credential is one API key. */
export function apiKeyForm(slug: ProviderSlug): SignInForm {
  return apiKeyFormStoringTo((apiKey, signal) => saveFor(slug, { apiKey }, signal));
}
