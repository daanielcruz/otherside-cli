import { listProviderChoices } from "@/engine/contract/registry.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  hasConfiguredProviderCredential,
} from "@/kernel/storage/credentials.ts";

/** The first provider, in the order sign-in lists them, holding a credential a session can use. */
export function firstSignedInProvider(bundle: CredentialsBundle | null): ProviderId | null {
  return (
    listProviderChoices().find(({ id }) => hasConfiguredProviderCredential(bundle, id))?.id ?? null
  );
}
