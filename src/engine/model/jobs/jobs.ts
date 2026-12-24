import { readyWebSearch } from "@/engine/contract/provider-fields.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import type { ProviderServiceContext } from "@/engine/contract/types.ts";
import { defaultModelForProvider, resolveModelId } from "@/engine/model/catalog.ts";
import { visionParserModel } from "@/engine/model/facts/capabilities.ts";
import { canSendNatively, resolveParserModel } from "@/engine/model/facts/capabilities-runtime.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { JobListKey } from "@/kernel/config/job-lists.ts";
import {
  isImageGeneratorProviderId,
  isNativeImageGeneratorProviderId,
  isProviderId,
  isVoiceProviderId,
  type ProviderId,
  type ProviderModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import { isExtraSignInId } from "@/kernel/storage/extra-sign-ins.ts";

/** Every job that needs a model or a provider, and that the user can point elsewhere. */
export const JOB_IDS = [
  "imageParsing",
  "imageGeneration",
  "webSearch",
  "dictation",
  "voiceConversation",
] as const;

export type JobId = (typeof JOB_IDS)[number];

/** The one search service that is not a provider: it needs no account. */
export const DUCKDUCKGO = "duckduckgo";

/** What a choice runs on: a model, a provider, or the search service.
 * `signInId`: string = extra sign-in, null = standard sign-in, undefined = follow session.
 */
export type JobModelTarget = ProviderModelRoute & { signInId?: string | null };
export type JobProviderTarget = { provider: ProviderId; signInId?: string | null };
export type JobTarget = JobModelTarget | JobProviderTarget | { provider: typeof DUCKDUCKGO };

export interface ParsedJobEntry {
  provider: ProviderId;
  signInId?: string;
  model?: string;
}

/** Parses `provider`, `provider:signInId`, `provider/model`, or `provider:signInId/model`. */
export function parseJobEntry(entry: string): ParsedJobEntry | null {
  const slash = entry.indexOf("/");
  const head = slash < 0 ? entry : entry.slice(0, slash);
  const model = slash < 0 ? undefined : entry.slice(slash + 1);
  if (model !== undefined && model.length === 0) return null;
  const colon = head.indexOf(":");
  const providerPart = colon < 0 ? head : head.slice(0, colon);
  const signInPart = colon < 0 ? undefined : head.slice(colon + 1);
  if (!isProviderId(providerPart)) return null;
  if (signInPart !== undefined && !isExtraSignInId(signInPart)) return null;
  return {
    provider: providerPart,
    ...(signInPart !== undefined ? { signInId: signInPart } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

/** Formats a job target into its canonical stored string entry. */
export function formatJobEntry(target: JobTarget): string {
  if (target.provider === DUCKDUCKGO) return DUCKDUCKGO;
  const head =
    typeof target.signInId === "string" ? `${target.provider}:${target.signInId}` : target.provider;
  return "model" in target ? `${head}/${target.model}` : head;
}

/**
 * Why an extra sign-in of `kind` cannot run `job` on `provider`, or null when it can.
 * Single source of truth used by choice listing, job resolution, and voice sign-in checks.
 */
export function extraSignInJobGap(job: JobId, provider: ProviderId, kind: string): string | null {
  if (job !== "dictation" && job !== "voiceConversation") return null;
  if (provider === "anthropic" && kind !== "oauth") {
    return kind === "api_key"
      ? `Anthropic ${JOBS[job].noun} needs the subscription sign-in; an API key cannot be used.`
      : `Anthropic ${JOBS[job].noun} needs the subscription sign-in; Amazon Bedrock cannot be used.`;
  }
  if (provider === "codex" && kind !== "oauth") {
    return `Codex ${JOBS[job].noun} needs a ChatGPT sign-in; an API key cannot be used.`;
  }
  if (provider === "antigravity" && job === "dictation") {
    return "Antigravity dictation does not support extra sign-ins.";
  }
  return null;
}

/** Choices that follow the session, as stored. */
export const FOLLOW_ENTRIES = ["session", "session:cheapest", "session:strongest"] as const;
export type FollowEntry = (typeof FOLLOW_ENTRIES)[number];

export function isFollowEntry(entry: string): entry is FollowEntry {
  return (FOLLOW_ENTRIES as readonly string[]).includes(entry);
}

export interface JobDefinition {
  /** A model job runs on a provider and model; a provider job on a provider's own service. */
  unit: "model" | "provider";
  /** The choices that follow the session this job takes. */
  follows: readonly FollowEntry[];
  /** What the job is called in a sentence: "Codex has no dictation." */
  noun: string;
  /**
   * The target a choice runs the job on, or null when it cannot do this job.
   * `follows` marks a choice that follows the session.
   */
  runs: (target: JobTarget, follows: boolean, ctx: ProviderServiceContext) => JobTarget | null;
  preferSession?: (session: ProviderModelRoute) => boolean;
  /** The list when the user has set none, read from the keys that held the job before. */
  list: (config: UserConfig) => string[];
  /** Where the list is stored in `jobs`, and the keys that held it before, removed when it is written. */
  stored?: { key: JobListKey; replaces: readonly (keyof UserConfig)[] };
  /** What runs when no choice names anything: the session's own model, or a service that needs no account. */
  whenNone?: "session" | JobTarget;
  /**
   * Whether the stored sign-in lets `provider` do the job, for a job that needs more than a
   * sign-in. It decides every choice, a choice that follows the session too, and no quota is read.
   */
  ready?: (provider: ProviderId, credentials: CredentialsBundle | null) => boolean;
  /** A job that always needs a provider takes no empty list. */
  min?: number;
}

function anyModel(target: JobTarget): JobTarget | null {
  return "model" in target ? target : null;
}

/** A model that sees images, or the model its provider reads images with. */
function readsImages(target: JobTarget): JobTarget | null {
  if (!("model" in target)) return null;
  if (canSendNatively(target.provider, target.model)) return target;
  const parser = visionParserModel(target.provider);
  if (parser === undefined) return null;
  return {
    provider: target.provider,
    model: parser,
    ...(target.signInId !== undefined ? { signInId: target.signInId } : {}),
  };
}

function providerOnly(target: JobTarget): JobProviderTarget | null {
  if (target.provider === DUCKDUCKGO) return null;
  return {
    provider: target.provider,
    ...(target.signInId !== undefined ? { signInId: target.signInId } : {}),
  };
}

/** The route a new session starts on before any backup, as the settings name it. */
export function startingRoute(
  config: Pick<UserConfig, "defaultProvider" | "defaultModel">,
): ProviderModelRoute {
  const provider = config.defaultProvider;
  const model = config.defaultModel || defaultModelForProvider(provider);
  return { provider, model: resolveModelId({ provider, model }) };
}

/** The list a job runs through now: the one the user saved, else the one its older keys describe. */
export function jobList(job: JobId, config: UserConfig): string[] {
  const { stored, list } = JOBS[job];
  return (stored && config.jobs?.[stored.key]) ?? list(config);
}

/**
 * The keys a saved list writes: the job's entry in `jobs`, and the older keys that held it
 * removed in the same write. A null list returns the job to its built-in list.
 */
export function jobListPatch(
  job: JobId,
  list: readonly string[] | null,
  config: UserConfig,
): { [K in keyof UserConfig]?: UserConfig[K] | undefined } {
  const { stored } = JOBS[job];
  if (!stored) return {};
  const jobs = { ...config.jobs };
  if (list === null) delete jobs[stored.key];
  else jobs[stored.key] = [...list];
  return {
    jobs: Object.keys(jobs).length > 0 ? jobs : undefined,
    ...Object.fromEntries(stored.replaces.map((key) => [key, undefined])),
  };
}

export const JOBS: Record<JobId, JobDefinition> = {
  imageParsing: {
    unit: "model",
    follows: FOLLOW_ENTRIES,
    noun: "image reading",
    preferSession: ({ provider, model }) => canSendNatively(provider, model),
    runs: readsImages,
    stored: { key: "imageParsing", replaces: ["imageParserProvider", "imageParserModel"] },
    list: (config) => {
      const parser = config.imageParserProvider;
      if (!parser) return ["session"];
      return ["session", `${parser}/${config.imageParserModel || resolveParserModel(parser)}`];
    },
  },
  imageGeneration: {
    unit: "provider",
    follows: ["session"],
    noun: "image generation",
    stored: { key: "imageGeneration", replaces: ["imageGenProvider"] },
    preferSession: () => true,
    runs: (target, follows, ctx) => {
      const { provider } = target;
      const can = follows ? isNativeImageGeneratorProviderId : isImageGeneratorProviderId;
      if (!can(provider) || getProviderConfig(provider)?.imageGenerationReady?.(ctx) === false)
        return null;
      return providerOnly(target);
    },
    list: (config) => {
      const chosen = config.imageGenProvider;
      if (chosen === "off") return [];
      return chosen ? [chosen] : ["session"];
    },
  },
  webSearch: {
    unit: "provider",
    follows: ["session"],
    noun: "web search",
    stored: { key: "webSearch", replaces: ["webSearchFallbackProvider"] },
    preferSession: () => true,
    runs: (target, follows, ctx) => {
      if (target.provider === DUCKDUCKGO) return target;
      const config = getProviderConfig(target.provider);
      if (follows && config?.hostedSearchOnly) return target;
      return readyWebSearch(config, ctx) ? providerOnly(target) : null;
    },
    list: (config) => ["session", config.webSearchFallbackProvider ?? DUCKDUCKGO],
    whenNone: { provider: DUCKDUCKGO },
  },
  dictation: {
    unit: "provider",
    follows: ["session"],
    noun: "dictation",
    stored: { key: "dictation", replaces: ["voiceProvider"] },
    runs: (target) => {
      const only = providerOnly(target);
      return only && isVoiceProviderId(only.provider) ? only : null;
    },
    list: (config) => {
      const chosen = config.voiceProvider;
      if (chosen === "off") return [];
      return chosen ? [chosen] : ["session"];
    },
  },
  voiceConversation: {
    unit: "provider",
    follows: ["session"],
    noun: "voice conversation",
    stored: { key: "voiceConversation", replaces: ["conversationFallbackProvider"] },
    runs: (target) => {
      const only = providerOnly(target);
      return only && getProviderConfig(only.provider)?.voiceConversation ? only : null;
    },
    ready: (provider, credentials) =>
      getProviderConfig(provider)?.voiceConversation?.ready(credentials) === true,
    list: (config) => {
      const saved = config.conversationFallbackProvider;
      return saved ? ["session", saved] : ["session"];
    },
    min: 1,
  },
};
