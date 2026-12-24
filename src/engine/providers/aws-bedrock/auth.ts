import type { SignInForm } from "@/engine/contract/login.ts";
import type { AuthStrategy } from "@/engine/contract/types.ts";
import {
  bedrockFormValues,
  bedrockSignInForms,
} from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import { forgetRoleCredentials } from "@/engine/providers/anthropic/bedrock/sso-session.ts";
import {
  type BedrockCredential,
  isBedrockSsoCredential,
  isUsableBedrockCredential,
  loadFor,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import { clearBedrockCatalogCache, refreshBedrockCatalog } from "./catalog.ts";
import { BEDROCK_PROVIDER } from "./routes.ts";

async function saveCredential(credential: BedrockCredential, signal?: AbortSignal): Promise<void> {
  await saveFor(BEDROCK_PROVIDER, credential, signal);
  if (isBedrockSsoCredential(credential)) forgetRoleCredentials();
  clearBedrockCatalogCache();
  await refreshBedrockCatalog({ force: true, ...(signal ? { signal } : {}) }).catch(() => false);
}

async function storedDefaults(): Promise<Record<string, string>> {
  return bedrockFormValues((await loadFor(BEDROCK_PROVIDER)) ?? undefined);
}

export const signInForms: readonly SignInForm[] = bedrockSignInForms(
  saveCredential,
  storedDefaults,
).map(({ group: _, ...form }) => form);

export const auth: AuthStrategy = {
  async load() {
    const stored = await loadFor(BEDROCK_PROVIDER);
    if (!isUsableBedrockCredential(stored)) return null;
    return { kind: "apiKey" in stored ? "api_key" : "oauth", raw: stored };
  },
  async refresh(credential) {
    return credential;
  },
  isExpired() {
    return false;
  },
};
