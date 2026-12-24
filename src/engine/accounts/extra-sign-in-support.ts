import {
  heldSentence,
  type SessionSignIn,
  SessionSignInStop,
} from "@/engine/accounts/session-sign-in.ts";
import type {
  ExtraSignInFlow,
  ExtraSignInListing,
  ExtraSignInSupport,
  ExtraSignInTarget,
  OAuthHandle,
  SignInForm,
} from "@/engine/contract/login.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  credentialsSnapshot,
  loadAll,
} from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  type ExtraSignIn,
  ExtraSignInRefusal,
  listExtraSignIns,
  readExtraSignIn,
  registerExtraSignInValidator,
  replaceExtraSignInCredential,
} from "@/kernel/storage/extra-sign-ins.ts";

/** A sign-in as an extra entry stores it: how it authenticates and its credential in that kind's shape. */
export interface KindedSignIn {
  kind: string;
  credential: unknown;
}

/** Stores a completed sign-in; it rejects with an `ExtraSignInRefusal` when nothing was stored. */
export type ExtraSignInStore<S> = (signIn: S, signal?: AbortSignal) => Promise<void>;

/** The browser sign-in of one kind, started with the installation identity of the entry it ends in. */
export interface ExtraSignInBrowser<S> {
  kind: string;
  begin(
    install: Readonly<Record<string, string>>,
    store: ExtraSignInStore<S>,
    signal?: AbortSignal,
  ): Promise<OAuthHandle>;
}

/** What a provider declares to keep extra sign-ins; everything else is the same for every provider. */
export interface ExtraSignInSpec<S> {
  provider: ProviderId;
  /** The name each kind is listed with; its keys are every kind an entry can be. */
  kindLabels: Readonly<Record<string, string>>;
  /** The sign-in methods that can add one. */
  addMethods: readonly string[];
  /** The entry as the sign-in it stores, or null when its credential does not have its kind's shape. */
  signInOf(entry: KindedSignIn): S | null;
  /** The sign-in as an entry stores it. */
  storedAs(signIn: S): KindedSignIn;
  /** What tells two sign-ins of the provider apart; empty when nothing does. */
  accountKey(signIn: S): string;
  /** The account an entry is kept to when it is signed in to again; undefined accepts any. */
  renewalAccount(signIn: S): string | undefined;
  /** The account replies are stamped with; never key material. */
  fingerprint(signIn: S): string;
  /** A masked hint of whose sign-in it is, shown only inside a list of sign-ins. */
  identityHint(signIn: S): string | undefined;
  /** The provider's standard sign-ins, so an account is never stored twice. */
  standardSignIns(bundle: CredentialsBundle): readonly S[];
  /** A new installation identity of the shape the standard sign-in's has. */
  freshInstall(): Readonly<Record<string, string>>;
  /**
   * The forms that complete a sign-in, storing what they accept through `store`:
   * every form a new entry can take, or those of `current`'s kind for an entry
   * signed in to again.
   */
  forms(store: ExtraSignInStore<S>, current: S | null): readonly SignInForm[];
  browser?: ExtraSignInBrowser<S>;
  /** Whether the process environment supplies the credential the standard sign-in uses. */
  heldByEnvironment(): boolean;
  /** Whether a sign-in can use `model`; every model when the provider does not say. */
  modelAvailable?(signIn: SessionSignIn, model: string): boolean;
}

/** Entries whose renewal was refused for good in this process, until they are signed in to again. */
const expiredEntries = new Map<ProviderId, Set<string>>();

function expiredOf(provider: ProviderId): Set<string> {
  let expired = expiredEntries.get(provider);
  if (!expired) {
    expired = new Set();
    expiredEntries.set(provider, expired);
  }
  return expired;
}

/** Marks an entry whose renewal the provider refused: it cannot be used until it is signed in to again. */
export function markExtraSignInExpired(provider: ProviderId, id: string): void {
  expiredOf(provider).add(id);
}

const EXPIRED = "This sign-in can no longer renew itself. Sign in to it again to use it.";
const OTHER_ACCOUNT =
  "That sign-in is another account, so the extra sign-in was left as it was. Sign in with its own account.";

function alreadyStoredSentence(provider: ProviderId): string {
  return `This account is already stored among the ${providerDisplayName(provider)} sign-ins, so nothing was added.`;
}

function notStored(): ExtraSignInRefusal {
  return new ExtraSignInRefusal("not_stored", "That sign-in is no longer stored.");
}

type StoredResult = { id: string; number: number; label: string };

/** The provider's extra sign-ins, as every client lists, adds, renews and uses them. */
export function createExtraSignInSupport<S>(spec: ExtraSignInSpec<S>): ExtraSignInSupport {
  const { provider } = spec;
  const expired = expiredOf(provider);
  registerExtraSignInValidator(provider, (entry) => spec.signInOf(entry) !== null);

  const defaultKindLabel = (kind: string): string => spec.kindLabels[kind] ?? kind;
  const storedResult = ({ id, number, label, kind }: ExtraSignIn): StoredResult => ({
    id,
    number,
    label: label ?? `${defaultKindLabel(kind)} ${number}`,
  });

  const alreadyStored = (all: CredentialsBundle, key: string): boolean => {
    if (key === "") return false;
    if (spec.standardSignIns(all).some((signIn) => spec.accountKey(signIn) === key)) return true;
    return listExtraSignIns(all, provider).some((entry) => {
      const signIn = spec.signInOf(entry);
      return signIn !== null && spec.accountKey(signIn) === key;
    });
  };

  const listing = (entry: ExtraSignIn): ExtraSignInListing | null => {
    const signIn = spec.signInOf(entry);
    if (!signIn) return null;
    const identity = spec.identityHint(signIn);
    const isExpired = expired.has(entry.id);
    return {
      ...storedResult(entry),
      ownLabel: entry.label !== undefined,
      kind: entry.kind,
      kindLabel: defaultKindLabel(entry.kind),
      ...(identity ? { identity } : {}),
      usable: !isExpired,
      ...(isExpired ? { unusable: { reason: "expired" as const, text: EXPIRED } } : {}),
    };
  };

  const flowOf = (
    save: (signIn: S, signal?: AbortSignal) => Promise<string>,
    install: Readonly<Record<string, string>>,
    current: S | null,
  ): ExtraSignInFlow => {
    let storedId: string | null = null;
    const store: ExtraSignInStore<S> = async (signIn, signal) => {
      storedId = await save(signIn, signal);
    };
    const { browser } = spec;
    const takesBrowser =
      browser !== undefined && (current === null || spec.storedAs(current).kind === browser.kind);
    return {
      forms: spec.forms(store, current),
      ...(takesBrowser
        ? { begin: (signal?: AbortSignal) => browser.begin(install, store, signal) }
        : {}),
      stored() {
        if (storedId === null) return null;
        const entry = readExtraSignIn(credentialsSnapshot(), provider, storedId);
        return entry ? storedResult(entry) : null;
      },
    };
  };

  const openAdd = (label: string | undefined): ExtraSignInFlow => {
    // The entry's installation identity exists from the start and is kept only by a completed sign-in.
    const install = spec.freshInstall();
    const save = async (signIn: S, signal?: AbortSignal) => {
      const key = spec.accountKey(signIn);
      const account = spec.renewalAccount(signIn);
      const { kind, credential } = spec.storedAs(signIn);
      return addExtraSignIn(
        provider,
        (all) => {
          if (alreadyStored(all, key))
            throw new ExtraSignInRefusal("already_stored", alreadyStoredSentence(provider));
          return {
            kind,
            ...(label !== undefined ? { label } : {}),
            addedAt: new Date().toISOString(),
            ...(account ? { account } : {}),
            install,
            credential,
          };
        },
        signal,
      );
    };
    return flowOf(save, install, null);
  };

  const openRenew = (id: string): ExtraSignInFlow => {
    const entry = readExtraSignIn(credentialsSnapshot(), provider, id);
    const current = entry ? spec.signInOf(entry) : null;
    if (!entry || !current) throw notStored();
    const save = async (signIn: S, signal?: AbortSignal) => {
      const { kind, credential } = spec.storedAs(signIn);
      const renewed = await replaceExtraSignInCredential(
        provider,
        id,
        (latest) => {
          if (latest.kind !== kind) throw new ExtraSignInRefusal("other_account", OTHER_ACCOUNT);
          if (latest.account !== undefined && spec.renewalAccount(signIn) !== latest.account)
            throw new ExtraSignInRefusal("other_account", OTHER_ACCOUNT);
          return credential;
        },
        signal,
      );
      expired.delete(id);
      return renewed.id;
    };
    return flowOf(save, entry.install, current);
  };

  return {
    addMethods: spec.addMethods,
    list: () =>
      listExtraSignIns(credentialsSnapshot(), provider).flatMap((entry) => listing(entry) ?? []),
    account: (entry) => {
      const signIn = spec.signInOf(entry);
      return signIn ? spec.fingerprint(signIn) : "";
    },
    accountKey: (entry) => {
      const signIn = spec.signInOf(entry);
      return signIn ? spec.accountKey(signIn) : "";
    },
    modelAvailable: (id, model) => {
      const entry = readExtraSignIn(credentialsSnapshot(), provider, id);
      if (entry === null) return false;
      return spec.modelAvailable?.({ kind: "extra", entry }, model) ?? true;
    },
    held: () => (spec.heldByEnvironment() ? heldSentence(provider) : null),
    open: (target: ExtraSignInTarget) =>
      target.kind === "add" ? openAdd(target.label) : openRenew(target.id),
  };
}

/** Where one extra sign-in's renewing tokens are read and its renewals written. */
export interface ExtraTokenSlot<T> {
  read(): Promise<T | null>;
  /** Stores renewed tokens unless another renewal already replaced `spent`, the refresh token they replace. */
  save(tokens: T, spent: string): Promise<void>;
  /** The stop when the entry holds no tokens. */
  missing(): Error;
  /** The stop when the provider refused the entry's refresh token and no other renewal won. */
  refused(): Error;
}

/** The token slot of extra sign-in `id`: renewals are written to that entry only. */
export function extraTokenSlot<T extends { refreshToken: string }>(
  provider: ProviderId,
  id: string,
  isTokens: (credential: unknown) => credential is T,
): ExtraTokenSlot<T> {
  const gone = () => new SessionSignInStop("gone", provider, id);
  return {
    read: async () => {
      const entry = readExtraSignIn(await loadAll(), provider, id);
      return entry && isTokens(entry.credential) ? entry.credential : null;
    },
    save: async (tokens, spent) => {
      await replaceExtraSignInCredential(provider, id, (latest) =>
        isTokens(latest.credential) && latest.credential.refreshToken === spent
          ? tokens
          : latest.credential,
      ).catch((error: unknown) => {
        throw error instanceof ExtraSignInRefusal ? gone() : error;
      });
    },
    missing: gone,
    refused: () => {
      markExtraSignInExpired(provider, id);
      return new SessionSignInStop("expired", provider, id);
    },
  };
}
