import type { FallbackEfforts } from "@/engine/contract/feature-flags.ts";
import type { ApiProvider, ProviderConfig } from "@/engine/contract/types.ts";
import type { CatalogModel } from "@/engine/model/catalog.ts";
import { PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import {
  Auth,
  anthropicApiKeyForm,
  beginLogin as anthropicBeginLogin,
} from "@/engine/providers/anthropic/auth.ts";
import { BEDROCK_SIGN_IN_FORMS } from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import { anthropicExtraSignIns } from "@/engine/providers/anthropic/extra-sign-ins.ts";
import { requestTransport, signInModelAvailable } from "@/engine/providers/anthropic/lane.ts";
import { dispatchToLane } from "@/engine/providers/anthropic/lane-transport.ts";
import { anthropicPromptAdapter } from "@/engine/providers/anthropic/prompt-adapter.ts";
import { anthropicSignInOverride } from "@/engine/providers/anthropic/sign-in-override.ts";
import { anthropicStoredSignIns } from "@/engine/providers/anthropic/stored-sign-ins.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { resolveAnthropicSignIn } from "@/kernel/storage/credentials.ts";
import { ANTHROPIC_VOICES } from "./conversation/voices.ts";

const PROVIDER: ApiProvider<"anthropic-messages"> = {
  id: "anthropic",
  api: "anthropic-messages",
  sourceId: "builtin",
  label: providerDisplayName("anthropic"),
  shortKey: "anthropic",
};

export const CLAUDE_FALLBACK_EFFORTS: FallbackEfforts = {
  levels: ["low", "medium", "high", "xhigh", "max"],
  default: "high",
};

export type AnthropicModelAugment = { cacheBreakpoints?: number };

export const MODELS: readonly CatalogModel<AnthropicModelAugment>[] = [
  {
    id: "claude-opus-5-6",
    displayName: "Opus 5.6",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    supports1m: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  },
  {
    id: "claude-opus-5-5",
    displayName: "Opus 5.5",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    supports1m: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-opus-4-8",
    displayName: "Opus 4.8",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    supports1m: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-opus-4-7",
    displayName: "Opus 4.7",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    supports1m: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "xhigh",
  },
  {
    id: "claude-opus-4-6",
    displayName: "Opus 4.6",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    supports1m: true,
    efforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-fable-5-2",
    displayName: "Fable 5.2",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  },
  {
    id: "claude-mythos-5-2",
    displayName: "Mythos 5.2",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  },
  {
    id: "claude-sonnet-5-6",
    displayName: "Sonnet 5.6",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "Sonnet 5.5",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
  {
    id: "claude-haiku-5-5",
    displayName: "Haiku 5.5",
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 967_000,
    provider: "anthropic",
    supportsPdf: true,
    onDemand: true,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
];

export const config: ProviderConfig<"anthropic-messages"> = {
  provider: PROVIDER,
  legacyModels: MODELS,
  auth: Auth,
  signupHint: "OAuth or API key — platform.claude.com",
  featureFlags: {
    fastMode: false,
    thinkingSuffix: true,
    supportsImages: true,
  },
  defaultModelId: "claude-opus-5-6",
  fallbackEfforts: CLAUDE_FALLBACK_EFFORTS,
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: anthropicPromptAdapter,
  voiceConversation: {
    ready: (credentials) => {
      const signIn = resolveAnthropicSignIn(credentials);
      return signIn?.lane === "oauth" && Boolean(signIn.credential.organizationUuid);
    },
    controls: { speeds: [] },
    speedMode: "native",
    spokenVoices: ANTHROPIC_VOICES,
    open: async (opening) =>
      (await import("./conversation/call.ts")).anthropicConversationProvider({
        ...opening,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
  },
  beginLogin: {
    kind: "oauth_pkce",
    begin: anthropicBeginLogin,
    forms: [anthropicApiKeyForm, ...BEDROCK_SIGN_IN_FORMS],
    storedSignIns: anthropicStoredSignIns,
    extraSignIns: anthropicExtraSignIns(signInModelAvailable),
    signInOverride: anthropicSignInOverride,
  },
  ...dispatchToLane(requestTransport),
};
