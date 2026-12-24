import { isRecord } from "@/kernel/std/value-guards.ts";

export interface ListedModel {
  readonly id: string;
  readonly display: string;
  readonly onDemand?: boolean;
}

export interface ListedProvider {
  readonly provider: string;
  readonly models: readonly ListedModel[];
}

/** The scope of a listing that covers every usable provider; any other names its one provider. */
export const EVERY_PROVIDER = "all";

/** The models a conversation is told it may hand work to. */
export interface ModelListing {
  readonly scope: string;
  readonly providers: readonly ListedProvider[];
}

export interface ModelListingChange {
  readonly listing: ModelListing;
  readonly removed: readonly ListedProvider[];
  readonly added: readonly ListedProvider[];
}

/** What `listing` names and `other` does not, whatever the order of either. */
function listedOnlyIn(listing: ModelListing, other: ModelListing): ListedProvider[] {
  const elsewhere = new Map(
    other.providers.map(({ provider, models }) => [provider, new Set(models.map(({ id }) => id))]),
  );
  return listing.providers
    .map(({ provider, models }) => ({
      provider,
      models: models.filter(({ id }) => elsewhere.get(provider)?.has(id) !== true),
    }))
    .filter(({ models }) => models.length > 0);
}

export function modelListingChange(
  told: ModelListing,
  present: ModelListing,
): ModelListingChange | null {
  const removed = listedOnlyIn(told, present);
  const added = listedOnlyIn(present, told);
  if (removed.length === 0 && added.length === 0) return null;
  return { listing: present, removed, added };
}

function readListedModel(value: unknown): ListedModel | null {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.display !== "string") {
    return null;
  }
  return {
    id: value.id,
    display: value.display,
    ...(value.onDemand === true ? { onDemand: true } : {}),
  };
}

function readEach<T>(value: unknown, read: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const entry of value) {
    const item = read(entry);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

function readListedProvider(value: unknown): ListedProvider | null {
  if (!isRecord(value) || typeof value.provider !== "string") return null;
  const models = readEach(value.models, readListedModel);
  return models === null ? null : { provider: value.provider, models };
}

export function readModelListing(value: unknown): ModelListing | null {
  if (!isRecord(value) || typeof value.scope !== "string") return null;
  const providers = readEach(value.providers, readListedProvider);
  return providers === null ? null : { scope: value.scope, providers };
}

export function readModelListings(value: unknown): ModelListing[] | null {
  return readEach(value, readModelListing);
}

export function readModelListingChange(value: unknown): ModelListingChange | null {
  if (!isRecord(value)) return null;
  const listing = readModelListing(value.listing);
  const removed = readEach(value.removed, readListedProvider);
  const added = readEach(value.added, readListedProvider);
  return listing === null || removed === null || added === null
    ? null
    : { listing, removed, added };
}
