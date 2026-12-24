import type { ApiProvider, ProviderConfig } from "@/engine/contract/types.ts";
import type { ModelEntry } from "@/engine/model/catalog.ts";
import { composeFlatMessages } from "@/engine/providers/_shared/compose-flat.ts";
import { PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import { openaiPromptAdapter } from "@/engine/providers/openai/prompt-adapter.ts";
import {
  Auth,
  beginLogin,
  opencodeGoApiKeyForm,
  revokeOpenCodeGoTokens,
} from "@/engine/providers/opencode-go/auth.ts";
import { wireModelId } from "@/engine/providers/opencode-go/envelope.ts";
import { openCodeGoExtraSignIns } from "@/engine/providers/opencode-go/extra-sign-ins.ts";
import { fingerprint } from "@/engine/providers/opencode-go/fingerprint.ts";
import {
  DEFAULT_MODEL_ID,
  findRoute,
  type GoRouteFacts,
  ROUTES,
  resolveRoute,
} from "@/engine/providers/opencode-go/routes.ts";
import { stream } from "@/engine/providers/opencode-go/stream.ts";
import { translateRequest, translateResponse } from "@/engine/providers/opencode-go/translate.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

const PROVIDER: ApiProvider<"openai-completions"> = {
  id: "opencode-go",
  api: "openai-completions",
  sourceId: "builtin",
  label: providerDisplayName("opencode-go"),
  shortKey: "opencode-go",
};

const OUTPUT_RESERVE_TOKENS = 16_384;

function autoCompactTokenLimit(route: GoRouteFacts): number {
  return route.contextWindow - route.outputLimit - OUTPUT_RESERVE_TOKENS;
}

function toModelEntry(route: GoRouteFacts): ModelEntry {
  return {
    id: route.id,
    displayName: route.displayName,
    contextWindow: route.contextWindow,
    autoCompactTokenLimit: autoCompactTokenLimit(route),
    provider: "opencode-go",
    efforts: [...route.efforts],
    defaultEffort: route.defaultEffort,
  };
}

export const MODELS: readonly ModelEntry[] = ROUTES.map(toModelEntry);

export { DEFAULT_MODEL_ID };

export const config: ProviderConfig<"openai-completions"> = {
  provider: PROVIDER,
  legacyModels: MODELS,
  runtimeModel: (id, source) => {
    const wire = wireModelId(id);
    const known = findRoute(wire);
    if (known) return toModelEntry(known);
    if (source !== "explicit") return undefined;
    return toModelEntry(resolveRoute(wire));
  },
  auth: Auth,
  signupHint: "OAuth or API key — OpenCode Go subscription",
  fingerprint,
  translateRequest,
  translateResponse,
  stream,
  featureFlags: {
    fastMode: false,
    thinkingSuffix: true,
    supportsImages: true,
  },
  defaultModelId: DEFAULT_MODEL_ID,
  allowsCustomModel: true,
  fallbackEfforts: { levels: ["low", "medium", "high", "xhigh", "max"], default: null },
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: openaiPromptAdapter,
  recoverableError: (err, ctx, attempt) =>
    classifyProviderError(err, {
      attempt: attempt ?? 1,
      provider: ctx.provider,
      model: ctx.model,
    }),
  usageDetails: { sourceLabel: "OpenCode Go", hasPlanPanel: true },
  beginLogin: {
    kind: "oauth_pkce",
    begin: beginLogin,
    forms: [opencodeGoApiKeyForm],
    extraSignIns: openCodeGoExtraSignIns(),
  },
  revokeCredential: revokeOpenCodeGoTokens,
  composeMessages: composeFlatMessages,
};
