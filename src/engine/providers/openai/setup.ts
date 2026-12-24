import { registerRuntimeModel } from "@/engine/model/catalog.ts";
import { currentConfig } from "@/engine/providers/openai/auth.ts";
import { type UserConfig, updateConfig } from "@/kernel/config/config.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { type OpenAiCustomCreds, saveFor } from "@/kernel/storage/credentials.ts";

export type CustomEndpointConfig = OpenAiCustomCreds &
  Required<Pick<OpenAiCustomCreds, "model" | "contextWindow">>;

export interface CustomConfigOptions {
  routing?:
    | {
        currentProvider: () => ProviderId;
        approve: (model: string, configurationChanged: boolean) => Promise<string | undefined>;
        activate: (model: string) => void;
      }
    | undefined;
  config?: UserConfig | undefined;
  onConfigChange?: ((config: UserConfig) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export async function saveCustomConfig(
  credentials: CustomEndpointConfig,
  options: CustomConfigOptions = {},
): Promise<string | undefined> {
  const previous = await currentConfig();
  options.signal?.throwIfAborted();
  const endpointChanged = previous.baseUrl !== credentials.baseUrl;
  const configurationChanged =
    endpointChanged ||
    previous.model !== credentials.model ||
    previous.contextWindow !== credentials.contextWindow ||
    previous.outputTokenLimit !== credentials.outputTokenLimit;
  const routedHere = options.routing?.currentProvider() === "openai";
  const credentialOnly = routedHere && !configurationChanged;
  const notice = credentialOnly
    ? undefined
    : await options.routing?.approve(credentials.model, routedHere && configurationChanged);
  options.signal?.throwIfAborted();
  const liveRefusal = notice !== undefined && routedHere;
  // A key entered for a refused endpoint must never reach the retained endpoint.
  if (!(liveRefusal && endpointChanged))
    await saveFor(
      "openai",
      liveRefusal ? { ...previous, apiKey: credentials.apiKey } : credentials,
      options.signal,
    );
  if (!liveRefusal && !credentialOnly)
    registerCustomModel(credentials.model, credentials.contextWindow);
  if (!notice && !credentialOnly && options.config) {
    const next = {
      ...options.config,
      defaultProvider: "openai" as const,
      defaultModel: credentials.model,
    };
    options.routing?.activate(credentials.model);
    options.onConfigChange?.(next);
    await updateConfig((current) => {
      current.defaultProvider = "openai";
      current.defaultModel = credentials.model;
    });
  }
  if (liveRefusal && endpointChanged)
    return `${notice}. Endpoint change refused; nothing was saved, including the new key.`;
  return notice;
}

export function registerCustomModel(model: string, contextWindow: number): void {
  registerRuntimeModel({
    id: model,
    displayName: model,
    contextWindow,
    provider: "openai",
    efforts: [],
    defaultEffort: null,
  });
}
