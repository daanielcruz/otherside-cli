import type { ApiProvider, ProviderConfig } from "@/engine/contract/types.ts";
import type { ModelEntry } from "@/engine/model/catalog.ts";
import { NO_EFFORT_AUTO, PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import { apiKeyForm } from "@/engine/providers/_shared/oauth/api-key.ts";
import { anthropicPromptAdapter } from "@/engine/providers/anthropic/prompt-adapter.ts";
import { Auth, beginLogin } from "@/engine/providers/zai/auth.ts";
import { composeZaiMessages } from "@/engine/providers/zai/compose.ts";
import { zaiExtraSignIns } from "@/engine/providers/zai/extra-sign-ins.ts";
import { fingerprint } from "@/engine/providers/zai/fingerprint.ts";
import { zaiStream } from "@/engine/providers/zai/stream.ts";
import {
  translateRequestZai as translateRequest,
  translateResponseZai as translateResponse,
} from "@/engine/providers/zai/translate.ts";
import { searchZai } from "@/engine/tools/zai.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

const PROVIDER: ApiProvider<"anthropic-messages"> = {
  id: "zai",
  api: "anthropic-messages",
  sourceId: "builtin",
  label: providerDisplayName("zai"),
  shortKey: "zai",
};

const GLM_LONG_CONTEXT_WINDOW = 1_000_000;
const GLM_5_TURBO_CONTEXT_WINDOW = 200_000;

const GLM_5_EFFORTS: EffortLevel[] = ["high", "max"];
const GLM_EXTENDED_EFFORTS: EffortLevel[] = ["low", "high", "max"];
const GLM_5_DEFAULT_EFFORT: EffortLevel = "max";

function longContextModel(
  id: string,
  displayName: string,
  efforts: EffortLevel[] = GLM_5_EFFORTS,
): ModelEntry {
  return {
    id,
    displayName,
    contextWindow: GLM_LONG_CONTEXT_WINDOW,
    autoCompactTokenLimit: 967_000,
    provider: "zai",
    efforts,
    defaultEffort: GLM_5_DEFAULT_EFFORT,
  };
}

export const MODELS: readonly ModelEntry[] = [
  longContextModel("glm-5.4", "GLM-5.4", GLM_EXTENDED_EFFORTS),
  longContextModel("glm-5.3", "GLM-5.3", GLM_EXTENDED_EFFORTS),
  longContextModel("glm-5.3-flash", "GLM-5.3-Flash", GLM_EXTENDED_EFFORTS),
  longContextModel("glm-5.2", "GLM-5.2"),
  {
    id: "glm-5-turbo",
    displayName: "GLM-5-Turbo",
    contextWindow: GLM_5_TURBO_CONTEXT_WINDOW,
    autoCompactTokenLimit: 167_000,
    provider: "zai",
    efforts: [],
    defaultEffort: null,
  },
];

export const config: ProviderConfig<"anthropic-messages"> = {
  provider: PROVIDER,
  legacyModels: MODELS,
  auth: Auth,
  signupHint: `OAuth or API key — ${PROVIDER.label} Coding Plan`,
  fingerprint,
  translateRequest,
  translateResponse,
  stream: zaiStream,
  featureFlags: {
    fastMode: false,
    thinkingSuffix: true,
    supportsImages: true,
  },
  defaultModelId: "glm-5.3",
  allowsCustomModel: false,
  fallbackEfforts: NO_EFFORT_AUTO,
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: anthropicPromptAdapter,
  recoverableError: (err, ctx, attempt) =>
    classifyProviderError(err, {
      attempt: attempt ?? 1,
      provider: ctx.provider,
      model: ctx.model,
    }),
  usageDetails: { sourceLabel: PROVIDER.label },
  beginLogin: {
    kind: "oauth_pkce",
    begin: beginLogin,
    forms: [apiKeyForm("zai")],
    extraSignIns: zaiExtraSignIns(),
  },
  composeMessages: composeZaiMessages,
  webSearch: searchZai,
  // The ZCode Anthropic surface forwards `event: ping` frames during content
  // silence, so the byte watchdog owns dead-socket detection. Content idle then
  // means a wedged model and must fail terminal rather than reconnect.
  streamEmitsKeepalive: true,
  // Long reasoning can stay event-silent while pings still flow; raise the
  // content-idle backstop so healthy think phases are not false-stalled.
  contentIdleTimeoutMs: 600_000,
};
