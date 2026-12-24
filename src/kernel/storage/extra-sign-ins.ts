import { credentialsPath } from "@/kernel/std/fs/paths.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  type CredentialsBundle,
  credentialSlugFor,
  updateStoredBundle,
} from "@/kernel/storage/credentials.ts";

/** Names an extra sign-in inside its provider; never given twice, also after a removal. */
export type ExtraSignInId = `x${number}`;

const EXTRA_SIGN_IN_ID = /^x[1-9][0-9]{0,5}$/;
const MAX_LABEL_CHARS = 40;

export function isExtraSignInId(value: unknown): value is ExtraSignInId {
  return typeof value === "string" && EXTRA_SIGN_IN_ID.test(value);
}

/** An extra sign-in as stored: how it authenticates, its credential and its own install identity. */
export interface ExtraSignInEntry {
  kind: string;
  label?: string;
  addedAt: string;
  /** The account the entry signs in as, where the provider returns one. */
  account?: string;
  install: Readonly<Record<string, string>>;
  credential: unknown;
}

export interface ExtraSignIn extends ExtraSignInEntry {
  id: ExtraSignInId;
  /** Current display position only. The standard sign-in always reserves the first place. */
  number: number;
}

type EntryValidator = (entry: ExtraSignInEntry) => boolean;
const entryValidators = new Map<ProviderId, EntryValidator>();

/** Use the provider's own credential rules before assigning display positions. */
export function registerExtraSignInValidator(provider: ProviderId, validate: EntryValidator): void {
  entryValidators.set(provider, validate);
}

/** Why storage refused a change; the caller turns it into its own words. */
export type ExtraSignInRefusalReason =
  | "unreadable"
  | "not_stored"
  | "already_stored"
  | "other_account"
  | "label";

export class ExtraSignInRefusal extends Error {
  constructor(
    readonly reason: ExtraSignInRefusalReason,
    message: string,
  ) {
    super(message);
    this.name = "ExtraSignInRefusal";
  }
}

interface ProviderEntries {
  next: number;
  entries: Record<string, unknown>;
}

function idNumber(id: string): number {
  return Number(id.slice(1));
}

function entryOf(value: unknown): ExtraSignInEntry | null {
  if (!isRecord(value)) return null;
  const { kind, label, addedAt, account, install, credential } = value;
  if (typeof kind !== "string" || !isRecord(install) || !isRecord(credential)) return null;
  if (!Object.values(install).every((field) => typeof field === "string")) return null;
  return {
    kind,
    ...(typeof label === "string" ? { label } : {}),
    addedAt: typeof addedAt === "string" ? addedAt : "",
    ...(typeof account === "string" ? { account } : {}),
    install: install as Record<string, string>,
    credential,
  };
}

/** The provider's stored value, or null when it is absent; throws when it cannot be read. */
function providerEntries(bundle: CredentialsBundle, provider: ProviderId): ProviderEntries | null {
  const all = bundle.extraSignIns;
  if (all === undefined) return null;
  if (!isRecord(all)) throw unreadable(provider);
  const value = all[provider];
  if (value === undefined) return null;
  if (!isRecord(value) || !isRecord(value.entries)) throw unreadable(provider);
  const next = typeof value.next === "number" && Number.isInteger(value.next) ? value.next : 1;
  return { next: Math.max(1, next), entries: value.entries };
}

function unreadable(provider: ProviderId): ExtraSignInRefusal {
  return new ExtraSignInRefusal(
    "unreadable",
    `The extra sign-ins of ${provider} in ${credentialsPath()} cannot be read; correct or remove that value by hand.`,
  );
}

function readableEntries(bundle: CredentialsBundle, provider: ProviderId): Record<string, unknown> {
  try {
    return providerEntries(bundle, provider)?.entries ?? {};
  } catch {
    return {};
  }
}

/** A provider rejecting a credential does not mean the person removed the sign-in. */
export function hasStoredExtraSignIn(
  bundle: CredentialsBundle,
  provider: ProviderId,
  id: string,
): boolean {
  return isExtraSignInId(id) && entryOf(readableEntries(bundle, provider)[id]) !== null;
}

/** Number only listed entries, in numeric id order, regardless of any number on disk. */
export function listExtraSignIns(bundle: CredentialsBundle, provider: ProviderId): ExtraSignIn[] {
  const entries = readableEntries(bundle, provider);
  const validate = entryValidators.get(provider);
  const ids = Object.keys(entries)
    .filter(isExtraSignInId)
    .sort((a, b) => idNumber(a) - idNumber(b));
  const listed: ExtraSignIn[] = [];
  for (const id of ids) {
    const entry = entryOf(entries[id]);
    if (!entry || validate?.(entry) === false) continue;
    listed.push({ id, ...entry, number: listed.length + 2 });
  }
  return listed;
}

export function readExtraSignIn(
  bundle: CredentialsBundle,
  provider: ProviderId,
  id: string,
): ExtraSignIn | null {
  return listExtraSignIns(bundle, provider).find((entry) => entry.id === id) ?? null;
}

/** A person's label: 1 to 40 characters, no line break; null when it is not one. */
export function normalizeExtraSignInLabel(label: string): string | null {
  const trimmed = label.trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > MAX_LABEL_CHARS) return null;
  return /[\r\n\u2028\u2029]/.test(trimmed) ? null : trimmed;
}

function labelRefusal(): ExtraSignInRefusal {
  return new ExtraSignInRefusal(
    "label",
    `A label has 1 to ${MAX_LABEL_CHARS} characters and no line break.`,
  );
}

function notStored(): ExtraSignInRefusal {
  return new ExtraSignInRefusal("not_stored", "That sign-in is no longer stored.");
}

function writableEntries(all: CredentialsBundle, provider: ProviderId): ProviderEntries {
  const stored = providerEntries(all, provider) ?? { next: 1, entries: {} };
  // Even an unreadable entry reserves its id, including when the counter is missing.
  for (const id of Object.keys(stored.entries)) {
    if (isExtraSignInId(id)) stored.next = Math.max(stored.next, idNumber(id) + 1);
  }
  if (all.extraSignIns === undefined) all.extraSignIns = {};
  (all.extraSignIns as Record<string, unknown>)[provider] = stored;
  return stored;
}

function changeEntries<T>(
  provider: ProviderId,
  change: (stored: ProviderEntries, all: CredentialsBundle) => T,
  signal?: AbortSignal,
): Promise<T> {
  const slug = credentialSlugFor(provider);
  let outcome: T | undefined;
  return updateStoredBundle(
    (all) => {
      outcome = change(writableEntries(all, provider), all);
      return true;
    },
    slug,
    signal,
  ).then(() => outcome as T);
}

/**
 * Stores a new entry under the next id. `build` runs inside the locked update
 * with the stored bundle and the id the entry will take; it throws an
 * `ExtraSignInRefusal` to store nothing.
 */
export function addExtraSignIn(
  provider: ProviderId,
  build: (all: CredentialsBundle, id: ExtraSignInId) => ExtraSignInEntry,
  signal?: AbortSignal,
): Promise<ExtraSignInId> {
  return changeEntries(
    provider,
    (stored, all) => {
      const id: ExtraSignInId = `x${stored.next}`;
      if (!isExtraSignInId(id)) throw unreadable(provider);
      const entry = build(all, id);
      if (entry.label !== undefined && normalizeExtraSignInLabel(entry.label) !== entry.label)
        throw labelRefusal();
      stored.entries[id] = entry;
      stored.next += 1;
      return id;
    },
    signal,
  );
}

/**
 * Replaces an entry's credential. `change` runs inside the locked update with
 * the stored entry and returns the credential to store, or throws an
 * `ExtraSignInRefusal`; returning the stored credential leaves the file as it is.
 */
export function replaceExtraSignInCredential(
  provider: ProviderId,
  id: string,
  change: (entry: ExtraSignIn, all: CredentialsBundle) => unknown,
  signal?: AbortSignal,
): Promise<ExtraSignIn> {
  return changeEntries(
    provider,
    (stored, all) => {
      const current = readExtraSignIn(all, provider, id);
      const raw = stored.entries[id];
      if (!current || !isRecord(raw)) throw notStored();
      const credential = change(current, all);
      stored.entries[id] = { ...raw, credential };
      return { ...current, credential };
    },
    signal,
  );
}

/** Sets the person's label, or returns the entry to its default label with `null`. */
export function setExtraSignInLabel(
  provider: ProviderId,
  id: string,
  label: string | null,
): Promise<void> {
  const normalized = label === null ? null : normalizeExtraSignInLabel(label);
  if (label !== null && normalized === null) return Promise.reject(labelRefusal());
  return changeEntries(provider, (stored) => {
    const raw = stored.entries[id];
    if (!isExtraSignInId(id) || !isRecord(raw) || !entryOf(raw)) throw notStored();
    const next = { ...raw };
    if (normalized === null) delete next.label;
    else next.label = normalized;
    stored.entries[id] = next;
  });
}

/** Removes by id and returns the entry's display position immediately before removal. */
export function removeExtraSignIn(provider: ProviderId, id: string): Promise<number> {
  return changeEntries(provider, (stored, all) => {
    const number = extraSignInNumberOf(all, provider, id);
    if (number === null) throw notStored();
    delete stored.entries[id];
    return number;
  });
}

/** Removed or unlisted entries have no display position. */
export function extraSignInNumberOf(
  bundle: CredentialsBundle,
  provider: ProviderId,
  id: string,
): number | null {
  return readExtraSignIn(bundle, provider, id)?.number ?? null;
}
