import {
  discoveryFailureMessage,
  fetchModelsForConfig,
  normalizeTokenLimitInput,
  testConfig,
  testFailureMessage,
} from "@/engine/providers/openai/models.ts";
import { saveCustomConfig } from "@/engine/providers/openai/setup.ts";
import { fastModeForProvider, type UserConfig } from "@/kernel/config/config.ts";
import { loadFor } from "@/kernel/storage/credentials.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import {
  contextWindowText,
  openAiCustomCredentialsPhase,
  type Phase,
  signInRouteNotice,
} from "@/ui/panels/login/flow";

export interface OpenAiCustomActions {
  beginOpenAiCustomConfig: () => void;
  discoverOpenAiModels: (current: Extract<Phase, { kind: "custom"; step: "credentials" }>) => void;
  startOpenAiTest: (current: Extract<Phase, { kind: "custom" }>, model: string) => void;
  saveOpenAiCustomConfig: (
    url: string,
    apiKey: string,
    model: string,
    contextWindow: number,
    outputTokenLimit: number | undefined,
    successMessage: string,
  ) => void;
}

export function createOpenAiCustomActions(deps: {
  setPhase: (p: Phase) => void;
  close: () => void;
  broker: Broker | undefined;
  config: UserConfig | undefined;
  onConfigChange: ((config: UserConfig) => void) | undefined;
}): OpenAiCustomActions {
  const { setPhase, close, broker, config, onConfigChange } = deps;

  const beginOpenAiCustomConfig = (): void => {
    setPhase(openAiCustomCredentialsPhase(null));
    void loadFor("openai").then((stored) => {
      setPhase(openAiCustomCredentialsPhase(stored ?? null));
    });
  };

  const discoverOpenAiModels = (
    current: Extract<Phase, { kind: "custom"; step: "credentials" }>,
  ) => {
    const url = current.url.trim();
    const apiKey = current.apiKey.trim();
    if (url.length === 0) {
      setPhase({ ...current, status: "fail", message: "base URL is required" });
      return;
    }
    setPhase({
      ...current,
      status: "discovering",
      message: "fetching models…",
    });
    void fetchModelsForConfig(url, apiKey).then((result) => {
      if (result.ok && result.models.length > 0) {
        setPhase({
          kind: "custom",
          step: "model",
          url,
          apiKey,
          model: result.models[0]?.id ?? "",
          contextWindow: contextWindowText(result.models[0]?.contextWindow, current.contextWindow),
          outputTokenLimit: current.outputTokenLimit,
          models: result.models,
          cursor: 0,
          manual: false,
          failedDiscovery: false,
          message: `Found ${result.models.length} model${result.models.length === 1 ? "" : "s"}.`,
        });
        return;
      }
      setPhase({
        kind: "custom",
        step: "model",
        url,
        apiKey,
        model: "",
        contextWindow: current.contextWindow,
        outputTokenLimit: current.outputTokenLimit,
        models: [],
        cursor: 0,
        manual: true,
        failedDiscovery: true,
        message: discoveryFailureMessage(result),
      });
    });
  };

  const startOpenAiTest = (current: Extract<Phase, { kind: "custom" }>, model: string) => {
    const trimmedModel = model.trim();
    const contextWindow =
      "contextWindow" in current ? normalizeTokenLimitInput(current.contextWindow) : null;
    const outputTokenLimit =
      "outputTokenLimit" in current ? normalizeTokenLimitInput(current.outputTokenLimit) : null;
    if (trimmedModel.length === 0) {
      if (current.step === "model") {
        setPhase({ ...current, message: "model id is required" });
      }
      return;
    }
    if (contextWindow === null) {
      if (current.step === "context") {
        setPhase({
          ...current,
          status: "fail",
          message: "context window is required",
        });
      }
      return;
    }
    setPhase({
      kind: "custom",
      step: "testing",
      url: current.url,
      apiKey: current.apiKey,
      model: trimmedModel,
      contextWindow: String(contextWindow),
      outputTokenLimit: outputTokenLimit ? String(outputTokenLimit) : "",
      message: "testing configuration…",
    });
    void testConfig(current.url, current.apiKey, trimmedModel, outputTokenLimit ?? undefined).then(
      (result) => {
        if (result.ok) {
          saveOpenAiCustomConfig(
            current.url,
            current.apiKey,
            trimmedModel,
            contextWindow,
            outputTokenLimit ?? undefined,
            "configured successfully",
          );
          return;
        }
        setPhase({
          kind: "custom",
          step: "test_failed",
          url: current.url,
          apiKey: current.apiKey,
          model: trimmedModel,
          contextWindow: String(contextWindow),
          outputTokenLimit: outputTokenLimit ? String(outputTokenLimit) : "",
          cursor: 0,
          message: testFailureMessage(result),
        });
      },
    );
  };

  const saveOpenAiCustomConfig = (
    url: string,
    apiKey: string,
    model: string,
    contextWindow: number,
    outputTokenLimit: number | undefined,
    successMessage: string,
  ) => {
    setPhase({
      kind: "custom",
      step: "saving",
      url,
      apiKey,
      model,
      contextWindow: String(contextWindow),
      outputTokenLimit: outputTokenLimit ? String(outputTokenLimit) : "",
      message: "saving…",
    });
    void (async () => {
      const notice = await saveCustomConfig(
        {
          apiKey,
          baseUrl: url,
          model,
          contextWindow,
          ...(outputTokenLimit ? { outputTokenLimit } : {}),
        },
        {
          config,
          onConfigChange,
          routing: broker
            ? {
                currentProvider: () => broker.read().provider,
                approve: (model, configurationChanged) =>
                  signInRouteNotice(
                    broker,
                    { provider: "openai", model },
                    { configurationChanged },
                  ),
                activate: (model) =>
                  broker.dispatch({
                    kind: "set_route",
                    source: "picker",
                    requestedModel: model,
                    route: { provider: "openai", model },
                    ...(config ? { fastMode: fastModeForProvider(config, "openai") } : {}),
                  }),
              }
            : undefined,
        },
      );
      setPhase({
        kind: "custom",
        step: "success",
        url,
        apiKey,
        model,
        contextWindow: String(contextWindow),
        outputTokenLimit: outputTokenLimit ? String(outputTokenLimit) : "",
        message: notice ?? successMessage,
      });
      setTimeout(() => close(), 700);
    })().catch((err) => {
      setPhase({
        kind: "custom",
        step: "test_failed",
        url,
        apiKey,
        model,
        contextWindow: String(contextWindow),
        outputTokenLimit: outputTokenLimit ? String(outputTokenLimit) : "",
        cursor: 1,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  };

  return {
    beginOpenAiCustomConfig,
    discoverOpenAiModels,
    startOpenAiTest,
    saveOpenAiCustomConfig,
  };
}
