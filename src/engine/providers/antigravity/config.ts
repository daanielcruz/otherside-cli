import type { ApiProvider, ProviderConfig } from "@/engine/contract/types.ts";
import type { ModelEntry } from "@/engine/model/catalog.ts";
import { composeFlatMessages } from "@/engine/providers/_shared/compose-flat.ts";
import { NO_EFFORT_AUTO, PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import { analyzeAudio } from "@/engine/providers/antigravity/audio.ts";
import { Auth, beginLogin, finalizeLogin } from "@/engine/providers/antigravity/auth.ts";
import { recoverableError } from "@/engine/providers/antigravity/fallback.ts";
import { fingerprint } from "@/engine/providers/antigravity/fingerprint.ts";
import { CARBON_4_MODEL_IDS } from "@/engine/providers/antigravity/models.ts";
import { antigravityPromptAdapter } from "@/engine/providers/antigravity/prompt-adapter.ts";
import { antigravityStream } from "@/engine/providers/antigravity/stream.ts";
import {
  translateRequestAntigravity,
  translateResponseAntigravity,
} from "@/engine/providers/antigravity/translate.ts";
import { refreshAntigravityQuotaWarning } from "@/engine/providers/antigravity/usage.ts";
import { searchAntigravity } from "@/engine/tools/antigravity.ts";
import { DEFAULT_BYTE_SILENCE_LIMIT_MS } from "@/kernel/std/stream/idle-timeout.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { VOICE_SPEEDS } from "@/kernel/std/types/voice-speed.ts";

const PROVIDER: ApiProvider<"anthropic-messages"> = {
  id: "antigravity",
  api: "anthropic-messages",
  sourceId: "builtin",
  label: providerDisplayName("antigravity"),
  shortKey: "antigravity",
};

const GEMINI_CONTEXT_WINDOW = 1_048_576;
const CLAUDE_55_CONTEXT_WINDOW = 1_000_000;

// Retired Gemini ids: a session, setting or pin saved on one opens on Gemini 4
// Hydrogen at its saved effort.
const RETIRED_GEMINI_MODEL_IDS: readonly string[] = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.1-pro",
];

// A session, setting or pin saved on Gemini 4 Argon opens on Gemini 4 Carbon at
// its saved effort; Carbon offers the same low, medium and high levels.
const RETIRED_ARGON_MODEL_IDS: readonly string[] = ["gemini-4-argon"];

export const MODELS: readonly ModelEntry[] = [
  {
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    contextWindow: GEMINI_CONTEXT_WINDOW,
    autoCompactTokenLimit: 1_015_576,
    provider: "antigravity",
    supports1m: true,
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
  },
  {
    id: "gemini-4-carbon",
    aliases: RETIRED_ARGON_MODEL_IDS,
    displayName: "Gemini 4 Carbon",
    contextWindow: GEMINI_CONTEXT_WINDOW,
    autoCompactTokenLimit: 1_015_576,
    provider: "antigravity",
    supports1m: true,
    supportsPdf: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  {
    id: "gemini-helium",
    displayName: "Gemini Helium",
    contextWindow: GEMINI_CONTEXT_WINDOW,
    autoCompactTokenLimit: 1_015_576,
    provider: "antigravity",
    supports1m: true,
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  },
  {
    id: "gemini-4-hydrogen",
    aliases: RETIRED_GEMINI_MODEL_IDS,
    displayName: "Gemini 4 Hydrogen",
    contextWindow: GEMINI_CONTEXT_WINDOW,
    autoCompactTokenLimit: 1_015_576,
    provider: "antigravity",
    supports1m: true,
    supportsPdf: true,
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
  },
  {
    id: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    contextWindow: CLAUDE_55_CONTEXT_WINDOW,
    autoCompactTokenLimit: 967_000,
    provider: "antigravity",
    onDemand: true,
    supports1m: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    contextWindow: CLAUDE_55_CONTEXT_WINDOW,
    autoCompactTokenLimit: 967_000,
    provider: "antigravity",
    onDemand: true,
    supports1m: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
  },
];

export const config: ProviderConfig<"anthropic-messages"> = {
  provider: PROVIDER,
  legacyModels: MODELS,
  auth: Auth,
  signupHint: "OAuth — Google (Antigravity / CloudCode)",
  fingerprint,
  translateRequest: translateRequestAntigravity,
  translateResponse: translateResponseAntigravity,
  stream: antigravityStream,
  // A healthy reply can go silent on this stream for minutes: thinking emits
  // nothing when thought summaries are not requested (sub-agents), and the
  // service holds the reply's last text until the whole function call is
  // generated. No keepalive rides the stream and every parsed frame already
  // counts as progress, so bytes are the only liveness proof — the content
  // deadline matches the byte deadline instead of firing ahead of it.
  contentIdleTimeoutMs: DEFAULT_BYTE_SILENCE_LIMIT_MS,
  featureFlags: {
    fastMode: false,
    thinkingSuffix: false,
    supportsImages: true,
  },
  defaultModelId: "gemini-4-hydrogen",
  fallbackEfforts: NO_EFFORT_AUTO,
  allowsCustomModel: true,
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: antigravityPromptAdapter,
  recoverableError,
  onTurnEnd: ({ completed }) => {
    if (completed) void refreshAntigravityQuotaWarning().catch(() => {});
  },
  webSearch: searchAntigravity,
  audioAnalysis: { models: CARBON_4_MODEL_IDS, analyze: analyzeAudio },
  voiceConversation: {
    ready: (credentials) => Boolean(credentials?.antigravity?.accessToken),
    controls: { speeds: VOICE_SPEEDS },
    speedMode: "native",
    open: async (opening) =>
      (await import("./conversation/provider.ts")).geminiConversationProvider(opening),
  },
  usageDetails: { sourceLabel: "Antigravity OAuth" },
  beginLogin: { kind: "oauth_pkce", begin: beginLogin, finalizeLogin },
  composeMessages: composeFlatMessages,
};
