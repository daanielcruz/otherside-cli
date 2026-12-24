import { SignInFieldError } from "@/engine/accounts/login.ts";
import type { ContinuingSignInForm, SignInChoice } from "@/engine/contract/login.ts";
import {
  discoveryFailureMessage,
  fetchModelsForConfig,
  formatContextWindow,
  normalizeTokenLimitInput,
  testConfig,
  testFailureMessage,
} from "@/engine/providers/openai/models.ts";
import { type CustomEndpointConfig, saveCustomConfig } from "@/engine/providers/openai/setup.ts";
import { loadFor } from "@/kernel/storage/credentials.ts";

function tokenCountRefusal(value: string): string | null {
  return normalizeTokenLimitInput(value) ? null : "Enter a positive token count.";
}

function baseUrlRefusal(value: string): string | null {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return null;
  } catch {
    return "Enter an HTTP or HTTPS base URL.";
  }
  return "Enter an HTTP or HTTPS base URL without embedded credentials.";
}

function withoutKey(message: string, apiKey: string): string {
  return apiKey ? message.replaceAll(apiKey, "[redacted]") : message;
}

/** The stored key belongs to the stored address alone: it is never sent to another one. */
async function storedKeyFor(baseUrl: string): Promise<string> {
  const stored = await loadFor("openai");
  return stored?.baseUrl === baseUrl ? stored.apiKey : "";
}

function requireContextWindow(value: number | null | undefined): number {
  if (!value) throw new SignInFieldError("contextWindow", "context window is required");
  return value;
}

export const customEndpointForm: ContinuingSignInForm = {
  method: "custom_endpoint",
  label: "OpenAI-compatible endpoint",
  fields: [
    { id: "baseUrl", label: "Base URL", secret: false, optional: false, validate: baseUrlRefusal },
    {
      id: "apiKey",
      label: "API key",
      secret: true,
      optional: true,
      description:
        "Leave empty for an endpoint without a key, or to keep the key stored for this address.",
    },
    {
      id: "model",
      label: "Model id",
      secret: false,
      optional: true,
      description: "Leave empty to choose from the endpoint's model list.",
    },
    {
      id: "contextWindow",
      label: "Context window",
      secret: false,
      optional: true,
      description: "Required unless the endpoint supplies it for the selected model.",
      validate: tokenCountRefusal,
    },
    {
      id: "outputTokenLimit",
      label: "Output token limit",
      secret: false,
      optional: true,
      validate: tokenCountRefusal,
    },
  ],
  async defaults() {
    const stored = await loadFor("openai");
    if (!stored) return {};
    return {
      ...(baseUrlRefusal(stored.baseUrl) ? {} : { baseUrl: stored.baseUrl }),
      ...(stored.model ? { model: stored.model } : {}),
      ...(stored.contextWindow ? { contextWindow: String(stored.contextWindow) } : {}),
      ...(stored.outputTokenLimit ? { outputTokenLimit: String(stored.outputTokenLimit) } : {}),
    };
  },
  async begin(values, { signal, onSelection }) {
    signal.throwIfAborted();
    const baseUrl = values.baseUrl ?? "";
    const apiKey = values.apiKey || (await storedKeyFor(baseUrl));
    signal.throwIfAborted();
    const model = values.model ?? "";
    const enteredContext = normalizeTokenLimitInput(values.contextWindow ?? "");
    const outputTokenLimit = normalizeTokenLimitInput(values.outputTokenLimit ?? "") ?? undefined;
    const discovery =
      !model || !enteredContext ? await fetchModelsForConfig(baseUrl, apiKey, signal) : undefined;
    signal.throwIfAborted();
    if (!model && !discovery?.models.length)
      throw new SignInFieldError(
        "model",
        withoutKey(discovery ? discoveryFailureMessage(discovery) : "model id is required", apiKey),
      );
    const contextWindow = model
      ? requireContextWindow(
          enteredContext ?? discovery?.models.find((item) => item.id === model)?.contextWindow,
        )
      : enteredContext;
    const result = (async () => {
      let selectedModel = model;
      let selectedContext = contextWindow;
      if (!selectedModel && discovery) {
        const choices: SignInChoice[] = discovery.models.map((item) => {
          const description = formatContextWindow(item.contextWindow);
          return {
            label: item.id,
            ...(description ? { description } : {}),
            fields: { model: item.id },
            validate: () => {
              requireContextWindow(enteredContext ?? item.contextWindow);
            },
          };
        });
        const choice = await onSelection("Choose a model.", choices, signal);
        choice.validate?.();
        selectedModel = choice.fields.model ?? "";
        selectedContext =
          enteredContext ??
          discovery.models.find((item) => item.id === selectedModel)?.contextWindow ??
          null;
      }
      signal.throwIfAborted();
      const credentials: CustomEndpointConfig = {
        baseUrl,
        apiKey,
        model: selectedModel,
        contextWindow: requireContextWindow(selectedContext),
        ...(outputTokenLimit ? { outputTokenLimit } : {}),
      };
      const tested = await testConfig(baseUrl, apiKey, selectedModel, outputTokenLimit, signal);
      signal.throwIfAborted();
      if (!tested.ok) {
        const choice = await onSelection(
          withoutKey(testFailureMessage(tested), apiKey),
          [
            { label: "Save anyway", fields: { action: "save" } },
            { label: "Stop", fields: { action: "stop" } },
          ],
          signal,
        );
        signal.throwIfAborted();
        if (choice.fields.action === "stop")
          throw new DOMException("Sign-in cancelled.", "AbortError");
      }
      await saveCustomConfig(credentials, { signal });
    })();
    return { result };
  },
};
