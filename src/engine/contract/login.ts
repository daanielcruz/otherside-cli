import { getProviderConfig } from "@/engine/contract/registry.ts";
import {
  isProviderId,
  PROVIDER_ID_VALUES,
  type ProviderId,
} from "@/kernel/std/types/provider-ids.ts";
import { credentialSlugFor, deleteFor, loadFor } from "@/kernel/storage/credentials.ts";
import type { ExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

export const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export const SIGN_IN_METHOD_VALUES = ["oauth", "api_key"] as const;
export type SignInMethod = (typeof SIGN_IN_METHOD_VALUES)[number];

export type ValidationIntent = "verify" | "change_auth" | "cancel";

export type ValidationHandler = (
  validationUrl: string,
  description: string,
) => Promise<ValidationIntent>;

export type FinalizeLoginResult = "ok" | "change_auth";

export interface SignInHandle {
  url?: string;
  result: Promise<unknown>;
  submitCode?: (pasted: string) => void;
  cancel?: () => void;
  message?: string;
  userCode?: string;
  verificationUrl?: string;
}

export interface OAuthHandle extends SignInHandle {
  url: string;
}

/** One value a sign-in form asks for. */
export interface SignInField {
  /** Stable id: the key of this value in a form submission. */
  id: string;
  label: string;
  /** Masked while typed and never echoed back. */
  secret: boolean;
  optional: boolean;
  /** Used when the value is left empty. */
  default?: string;
  description?: string;
  /** A message for a value the provider would refuse, or null; it receives the trimmed value. */
  validate?: (value: string) => string | null;
}

/** One option a sign-in asks the user to choose; `fields` are what choosing it submits. */
export interface SignInChoice {
  label: string;
  description?: string;
  fields: Readonly<Record<string, string>>;
  /** Refuses a choice by field while the sign-in can still accept a corrected submission. */
  validate?: () => void;
}

/** Asks the user to pick one of several choices; resolves with the one picked. */
export type SelectionHandler = (
  prompt: string,
  choices: readonly SignInChoice[],
  signal: AbortSignal,
) => Promise<SignInChoice>;

interface SignInFormBase {
  /** `api_key` for the API-key form every client knows; any other id is provider-specific. */
  method: string;
  label: string;
  /** Heading shared by the forms listed together under it. */
  group?: string;
  fields: readonly SignInField[];
  /** Catalog reads must not launch external tools to discover field values. */
  defaults?: (source?: "catalog" | "form") => Promise<Readonly<Record<string, string>>>;
}

/** A sign-in that is complete once its fields are entered: no browser and no callback. */
export interface SavedSignInForm extends SignInFormBase {
  /** Stores the credential; values hold every declared field that was entered or defaulted. */
  save(values: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<void>;
  begin?: never;
}

/** A sign-in that continues after accepting its values, with optional browser approval or choices. */
export interface ContinuingSignInForm extends SignInFormBase {
  begin(
    values: Readonly<Record<string, string>>,
    options: { signal: AbortSignal; onSelection: SelectionHandler },
  ): Promise<SignInHandle>;
  save?: never;
}

export type SignInForm = SavedSignInForm | ContinuingSignInForm;

/** A sign-in whose credentials the provider still holds, in use or ready to be put back in use. */
export interface StoredSignIn {
  /** Stable id: names this sign-in when a client asks to use it. */
  id: string;
  label: string;
  inUse: boolean;
  /** Makes this the sign-in in use without asking for it again; rejects with the provider's refusal. */
  use(): Promise<void>;
}

/** The process holds which sign-in is in use: switching is refused, and only some methods take effect. */
export interface SignInOverride {
  /** The kind of sign-in the process holds in use. */
  lane: string;
  /** Why another sign-in is refused, and what lifts the hold. */
  message: string;
  /** The methods whose result is the held lane, `oauth` included when it is one. */
  methods: readonly string[];
}

/** Where an extra sign-in's result goes: a new entry, or an existing one signed in again. */
export type ExtraSignInTarget = { kind: "add"; label?: string } | { kind: "renew"; id: string };

/** An extra sign-in as a list of sign-ins shows it; every word is the agent's. */
export interface ExtraSignInListing {
  id: string;
  /** Shown beside the provider's name; the standard sign-in has none. */
  number: number;
  /** Whether `label` is the person's own rather than the agent's default. */
  ownLabel: boolean;
  label: string;
  kind: string;
  kindLabel: string;
  /** Already masked; shown only inside a list of sign-ins. */
  identity?: string;
  usable: boolean;
  /** Why it cannot be used, when it cannot. */
  unusable?: { reason: "expired"; text: string };
}

/** One sign-in whose result goes to an extra sign-in instead of the standard one. */
export interface ExtraSignInFlow {
  /** The forms that can complete it, in the order the provider lists its own. */
  forms: readonly SignInForm[];
  /** The browser sign-in, when the entry's kind takes one. */
  begin?: (signal?: AbortSignal) => Promise<OAuthHandle>;
  /** The entry the completed sign-in stored, once it has. */
  stored(): { id: string; number: number; label: string } | null;
}

/** A provider that keeps extra sign-ins beside its standard one. */
export interface ExtraSignInSupport {
  /** The sign-in methods that can add one. */
  addMethods: readonly string[];
  list(): readonly ExtraSignInListing[];
  /** Whether the entry can use `model`; asked of the entry itself, never of the standard sign-in. */
  modelAvailable(id: string, model: string): boolean;
  /** The account an entry names, as replies are stamped with it; never key material. */
  account(entry: ExtraSignIn): string;
  /** What tells the entry's account apart from every other of the provider; empty when nothing does. */
  accountKey(entry: ExtraSignIn): string;
  /** The sentence that says the process environment holds the provider, or null. */
  held(): string | null;
  /** Starts a sign-in to `target`; refuses an entry that is not stored. */
  open(target: ExtraSignInTarget): ExtraSignInFlow;
}

export type { ExtraSignIn };

export type LoginFlow =
  | {
      kind: "oauth_pkce";
      begin: (signal?: AbortSignal) => Promise<OAuthHandle>;
      forms?: readonly SignInForm[];
      extraSignIns?: ExtraSignInSupport;
      /** Read each time a client lists the provider's methods. */
      storedSignIns?: () => readonly StoredSignIn[];
      /** Set while the process environment holds the sign-in in use. */
      signInOverride?: () => SignInOverride | null;
      finalizeLogin?: (opts: {
        onValidation: ValidationHandler;
        signal?: AbortSignal;
      }) => Promise<FinalizeLoginResult>;
    }
  | { kind: "oauth_redirect_only"; login: () => Promise<unknown> }
  | { kind: "form"; forms: readonly SignInForm[]; extraSignIns?: ExtraSignInSupport }
  | { kind: "openai_custom"; forms: readonly SignInForm[] };

export function normalizeLoginProvider(input: string | null): ProviderId | null {
  const provider = input?.trim().toLowerCase();
  return isProviderId(provider) ? provider : null;
}

export async function runLogout(providerInput: string | null): Promise<string[]> {
  const provider = normalizeLoginProvider(providerInput);
  if (!provider) {
    throw new Error(
      `unknown provider ${JSON.stringify(providerInput)} — use ${PROVIDER_ID_VALUES.join(", ")}`,
    );
  }
  const slug = credentialSlugFor(provider);
  const revoke = getProviderConfig(provider)?.revokeCredential;
  if (revoke) {
    const stored = await loadFor(slug);
    if (stored) await revoke(stored).catch(() => {});
  }
  await deleteFor(slug);
  return [`Cleared cached credentials for ${provider}.`];
}
