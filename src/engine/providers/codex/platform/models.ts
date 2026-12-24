import { isRecord } from "@/kernel/std/value-guards.ts";
import type { CodexApiKeyCreds } from "@/kernel/storage/credentials.ts";
import { PLATFORM_MODELS_URL, platformJsonHeaders } from "./fingerprint.ts";

/** The model list could not be read; `rejectedKey` says the Platform refused the key itself. */
export class PlatformModelListError extends Error {
  constructor(
    message: string,
    readonly rejectedKey: boolean,
  ) {
    super(message);
    this.name = "PlatformModelListError";
  }
}

/** The ids of every model the Platform lists for `apiKey`. */
export async function fetchPlatformModelIds(
  apiKey: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const response = await fetch(PLATFORM_MODELS_URL, {
    method: "GET",
    headers: platformJsonHeaders(apiKey),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 401 || response.status === 403) {
    throw new PlatformModelListError(
      `OpenAI refused this API key (HTTP ${response.status}). Check the key and try again.`,
      true,
    );
  }
  if (!response.ok) {
    throw new PlatformModelListError(
      `OpenAI did not list the key's models (HTTP ${response.status}). Try again in a moment.`,
      false,
    );
  }
  return modelIdsOf(await response.json());
}

function modelIdsOf(payload: unknown): string[] {
  const data = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  return data.flatMap((model) =>
    isRecord(model) && typeof model.id === "string" ? [model.id] : [],
  );
}

/**
 * Whether a Platform key can use `modelId`: the Platform listed it when the key
 * was saved. A key saved without a list answers yes and lets the request decide.
 */
export function platformOffersModel(credential: CodexApiKeyCreds, modelId: string): boolean {
  return credential.models === undefined || credential.models.includes(modelId);
}
