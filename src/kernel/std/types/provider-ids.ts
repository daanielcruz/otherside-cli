export const PROVIDER_ID_VALUES = [
  "anthropic",
  "antigravity",
  "codex",
  "deepseek",
  "zai",
  "xai",
  "kimi",
  "minimax",
  "openai",
  "opencode-go",
  "google-cloud",
  "aws-bedrock",
] as const;

export type ProviderId = (typeof PROVIDER_ID_VALUES)[number];

export const PROVIDER_LABELS = {
  anthropic: "Anthropic",
  antigravity: "Antigravity",
  codex: "Codex",
  deepseek: "DeepSeek",
  zai: "Z.AI",
  xai: "xAI",
  kimi: "Kimi",
  minimax: "MiniMax",
  openai: "OpenAI Custom",
  "opencode-go": "OpenCode Go",
  "google-cloud": "Google Cloud",
  "aws-bedrock": "AWS Bedrock",
} as const satisfies Record<ProviderId, string>;

/** Formatted display name; never the raw slug id. */
export function providerDisplayName(provider: ProviderId): string {
  return PROVIDER_LABELS[provider];
}

/** Canonical identity of one concrete model route; a model never exists outside its provider. */
export interface ProviderModelRoute {
  provider: ProviderId;
  model: string;
}

/** Local display identity. A standard sign-in is null; an unobserved one is absent. */
export interface AgentRunRoute extends ProviderModelRoute {
  signInId?: string | null | undefined;
}

export function modelRoute(provider: ProviderId, model: string): ProviderModelRoute {
  return { provider, model };
}

/** Prefer an atomic route. A partial legacy pair cannot identify a model. */
export function resolveModelRoute(input: {
  route?: ProviderModelRoute | undefined;
  provider?: ProviderId | undefined;
  model?: string | undefined;
}): ProviderModelRoute | undefined {
  const { provider, model } = input.route ?? input;
  return provider && model ? modelRoute(provider, model) : undefined;
}

export const IMAGE_GENERATOR_PROVIDER_ID_VALUES = [
  "codex",
  "xai",
  "antigravity",
  "minimax",
  "zai",
] as const;
export type ImageGeneratorProviderId = (typeof IMAGE_GENERATOR_PROVIDER_ID_VALUES)[number];
export type ImageGeneratorSelection = "off" | ImageGeneratorProviderId;

/** Generators a provider's own turns use when no generator is selected; any other runs only when chosen. */
export const NATIVE_IMAGE_GENERATOR_PROVIDER_ID_VALUES = [
  "codex",
  "xai",
  "antigravity",
] as const satisfies readonly ImageGeneratorProviderId[];
export type NativeImageGeneratorProviderId =
  (typeof NATIVE_IMAGE_GENERATOR_PROVIDER_ID_VALUES)[number];

export const VOICE_PROVIDER_ID_VALUES = ["anthropic", "codex", "xai", "antigravity"] as const;
export type VoiceProviderId = (typeof VOICE_PROVIDER_ID_VALUES)[number];
export type VoiceProviderSelection = "off" | VoiceProviderId;

export function voiceProviderLabel(provider: VoiceProviderId): string {
  return provider === "xai" ? "Grok" : providerDisplayName(provider);
}

const PROVIDER_ID_SET: ReadonlySet<string> = new Set(PROVIDER_ID_VALUES);
const IMAGE_GENERATOR_PROVIDER_ID_SET: ReadonlySet<string> = new Set(
  IMAGE_GENERATOR_PROVIDER_ID_VALUES,
);
const NATIVE_IMAGE_GENERATOR_PROVIDER_ID_SET: ReadonlySet<string> = new Set(
  NATIVE_IMAGE_GENERATOR_PROVIDER_ID_VALUES,
);
const VOICE_PROVIDER_ID_SET: ReadonlySet<string> = new Set(VOICE_PROVIDER_ID_VALUES);

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && PROVIDER_ID_SET.has(value);
}

export const LEGACY_ZAI_ID = "glm";

export function canonicalProviderId(value: unknown): ProviderId | undefined {
  if (value === LEGACY_ZAI_ID) return "zai";
  return isProviderId(value) ? value : undefined;
}

export function canonicalProviderKeys<T>(values: Record<string, T>): Record<string, T> {
  if (!Object.hasOwn(values, LEGACY_ZAI_ID)) return values;
  const { [LEGACY_ZAI_ID]: saved, ...rest } = values;
  if (saved !== undefined && !Object.hasOwn(rest, "zai")) rest.zai = saved;
  return rest;
}

export function isImageGeneratorProviderId(value: unknown): value is ImageGeneratorProviderId {
  return typeof value === "string" && IMAGE_GENERATOR_PROVIDER_ID_SET.has(value);
}

export function isNativeImageGeneratorProviderId(
  value: unknown,
): value is NativeImageGeneratorProviderId {
  return typeof value === "string" && NATIVE_IMAGE_GENERATOR_PROVIDER_ID_SET.has(value);
}

export function isImageGeneratorSelection(value: unknown): value is ImageGeneratorSelection {
  return value === "off" || isImageGeneratorProviderId(value);
}

export function isVoiceProviderId(value: unknown): value is VoiceProviderId {
  return typeof value === "string" && VOICE_PROVIDER_ID_SET.has(value);
}

export function isVoiceProviderSelection(value: unknown): value is VoiceProviderSelection {
  return value === "off" || isVoiceProviderId(value);
}
