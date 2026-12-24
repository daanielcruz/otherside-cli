import type { SignInForm } from "@/engine/contract/login.ts";
import { API_KEY_FIELD } from "@/engine/providers/_shared/oauth/api-key.ts";
import { freshCodexInstall } from "@/engine/providers/codex/auth.ts";
import { type CodexApiKeyCreds, saveCodexApiKey } from "@/kernel/storage/credentials.ts";
import { fetchPlatformModelIds } from "./models.ts";

type PlatformKey = Pick<CodexApiKeyCreds, "apiKey" | "models">;

/**
 * The Platform key form, storing what it accepts through `store`. A key is
 * accepted once the Platform lists its models, and the list is kept with it.
 */
export function codexApiKeyFormStoringTo(
  store: (credential: PlatformKey, signal?: AbortSignal) => Promise<void>,
): SignInForm {
  return {
    method: "api_key",
    label: "Use an API key",
    fields: [
      {
        ...API_KEY_FIELD,
        description: "An OpenAI Platform key (sk-…). Requests are billed to its organization.",
      },
    ],
    save: async ({ apiKey = "" }, signal) => {
      const key = apiKey.trim();
      if (!key) throw new Error("Enter an OpenAI API key.");
      const models = await fetchPlatformModelIds(key, signal);
      await store({ apiKey: key, models }, signal);
    },
  };
}

/** The standard sign-in's key form: the key replaces ChatGPT tokens. */
export const codexApiKeyForm: SignInForm = codexApiKeyFormStoringTo((credential, signal) =>
  saveCodexApiKey(credential, freshCodexInstall(), signal),
);
