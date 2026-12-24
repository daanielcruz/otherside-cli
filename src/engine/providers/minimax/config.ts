import type { ApiProvider, ProviderConfig } from "@/engine/contract/types.ts";
import type { ModelEntry } from "@/engine/model/catalog.ts";
import { NO_EFFORT_AUTO, PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import { apiKeyForm } from "@/engine/providers/_shared/oauth/api-key.ts";
import { anthropicPromptAdapter } from "@/engine/providers/anthropic/prompt-adapter.ts";
import { composeKimiMessages } from "@/engine/providers/kimi/compose.ts";
import { Auth, extraSignIns } from "@/engine/providers/minimax/auth.ts";
import { fingerprint } from "@/engine/providers/minimax/fingerprint.ts";
import { minimaxStream } from "@/engine/providers/minimax/stream.ts";
import {
  translateRequestMinimax as translateRequest,
  translateResponseMinimax as translateResponse,
} from "@/engine/providers/minimax/translate.ts";
import { searchMinimax } from "@/engine/tools/minimax.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { EFFORT_LEVEL_VALUES } from "@/kernel/std/types/effort.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

const PROVIDER: ApiProvider<"anthropic-messages"> = {
  id: "minimax",
  api: "anthropic-messages",
  sourceId: "builtin",
  label: providerDisplayName("minimax"),
  shortKey: "minimax",
};

const M3_CONTEXT_WINDOW = 1_000_000;
const M3_AUTO_COMPACT_TOKEN_LIMIT = 524_288;
const M2_7_CONTEXT_WINDOW = 204_800;

export const MODELS: readonly ModelEntry[] = [
  {
    id: "minimax-m3.1-flash",
    displayName: "MiniMax M3.1 Flash",
    contextWindow: M3_CONTEXT_WINDOW,
    autoCompactTokenLimit: M3_AUTO_COMPACT_TOKEN_LIMIT,
    provider: "minimax",
    supports1m: true,
    efforts: [...EFFORT_LEVEL_VALUES],
    defaultEffort: "max",
  },
  {
    id: "minimax-m3",
    displayName: "MiniMax M3",
    contextWindow: M3_CONTEXT_WINDOW,
    autoCompactTokenLimit: M3_AUTO_COMPACT_TOKEN_LIMIT,
    provider: "minimax",
    supports1m: true,
    efforts: [],
    defaultEffort: null,
  },
  {
    id: "minimax-m2.7",
    displayName: "MiniMax M2.7 (legacy)",
    contextWindow: M2_7_CONTEXT_WINDOW,
    autoCompactTokenLimit: 171_800,
    provider: "minimax",
    onDemand: true,
    efforts: [],
    defaultEffort: null,
  },
];

export const config: ProviderConfig<"anthropic-messages"> = {
  provider: PROVIDER,
  legacyModels: MODELS,
  auth: Auth,
  signupHint: "API key — platform.minimax.io",
  fingerprint,
  translateRequest,
  translateResponse,
  stream: minimaxStream,
  webSearch: searchMinimax,
  featureFlags: {
    fastMode: false,
    thinkingSuffix: false,
    supportsImages: true,
  },
  defaultModelId: "minimax-m3.1-flash",
  fallbackEfforts: NO_EFFORT_AUTO,
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: anthropicPromptAdapter,
  recoverableError: (err, ctx, attempt) =>
    classifyProviderError(err, {
      attempt: attempt ?? 1,
      provider: ctx.provider,
      model: ctx.model,
    }),
  usageDetails: { sourceLabel: "API key" },
  beginLogin: { kind: "form", forms: [apiKeyForm("minimax")], extraSignIns: extraSignIns() },
  composeMessages: composeKimiMessages,
};
