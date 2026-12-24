import { type ModelEntry, parseModelId } from "@/engine/model/catalog.ts";
import {
  anthropicProfileName,
  inferenceProfileId,
  inferenceProfilePrefix,
} from "@/engine/providers/anthropic/bedrock/models.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";

export const BEDROCK_PROVIDER = "aws-bedrock" as const;
export const DEFAULT_MODEL = "claude-opus-5-5";

export type BedrockFamily = "anthropic" | "zai" | "openai";

export interface BedrockModelRoute {
  readonly id: string;
  readonly displayName: string;
  readonly family: BedrockFamily;
  readonly contextWindow: number;
  readonly autoCompactTokenLimit: number;
  readonly efforts: readonly EffortLevel[];
  readonly defaultEffort: EffortLevel | null;
}

const CONTEXT_1M = 1_000_000;
const COMPACT_1M = 967_000;
const CONTEXT_200K = 200_000;
const COMPACT_200K = 180_000;

const CLAUDE_5_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const OPUS_46_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "max"];
const GLM_54_EFFORTS: readonly EffortLevel[] = ["low", "high", "max"];
const QUALIFIED_PROFILE = /^(us-gov|us|eu|apac|global)\./;

export function familyForProfile(profileId: string): BedrockFamily {
  if (profileId.includes(".anthropic.") || profileId.startsWith("anthropic.")) return "anthropic";
  if (profileId.includes(".zai.") || profileId.startsWith("zai.")) return "zai";
  return "openai";
}

export function effortSpecFor(profileId: string): {
  efforts: readonly EffortLevel[];
  defaultEffort: EffortLevel | null;
} {
  const lower = profileId.toLowerCase();
  if (lower.includes("claude-fable-5"))
    return { efforts: CLAUDE_5_EFFORTS, defaultEffort: "medium" };
  if (
    lower.includes("claude-opus-5") ||
    lower.includes("claude-sonnet-5") ||
    lower.includes("claude-haiku-5") ||
    lower.includes("claude-opus-4-8") ||
    lower.includes("claude-opus-4-7") ||
    lower.includes("kimi-k3")
  ) {
    return { efforts: CLAUDE_5_EFFORTS, defaultEffort: "high" };
  }
  if (lower.includes("claude-opus-4-6") || lower.includes("claude-sonnet-4-6")) {
    return { efforts: OPUS_46_EFFORTS, defaultEffort: "high" };
  }
  if (lower.includes("glm-5.4") || lower.includes("glm-5.3")) {
    return { efforts: GLM_54_EFFORTS, defaultEffort: "max" };
  }
  return { efforts: [], defaultEffort: null };
}

export function contextWindowFor(profileId: string): number {
  const lower = profileId.toLowerCase();
  if (
    lower.includes("claude-opus-5") ||
    lower.includes("claude-sonnet-5") ||
    lower.includes("claude-haiku-5") ||
    lower.includes("claude-fable-5") ||
    lower.includes("claude-opus-4-8") ||
    lower.includes("claude-opus-4-7") ||
    lower.includes("claude-opus-4-6") ||
    lower.includes("claude-sonnet-4-6") ||
    lower.includes("glm-5") ||
    lower.includes("kimi-k3")
  ) {
    return CONTEXT_1M;
  }
  return CONTEXT_200K;
}

export function autoCompactLimitFor(contextWindow: number): number {
  return contextWindow >= CONTEXT_1M ? COMPACT_1M : COMPACT_200K;
}

export const FALLBACK_ROUTES: readonly BedrockModelRoute[] = [
  {
    id: "claude-opus-5-6",
    displayName: "Anthropic Claude Opus 5.6",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: CLAUDE_5_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: DEFAULT_MODEL,
    displayName: "Anthropic Claude Opus 5.5",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: CLAUDE_5_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-5-6",
    displayName: "Anthropic Claude Sonnet 5.6",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: CLAUDE_5_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "Anthropic Claude Sonnet 5.5",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: CLAUDE_5_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-fable-5-2",
    displayName: "Anthropic Claude Fable 5.2",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: CLAUDE_5_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "claude-haiku-5-5",
    displayName: "Anthropic Claude Haiku 5.5",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: CLAUDE_5_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-opus-4-6",
    displayName: "Anthropic Claude Opus 4.6",
    family: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: OPUS_46_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "zai.glm-5.4",
    displayName: "Z.AI GLM 5.4",
    family: "zai",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: GLM_54_EFFORTS,
    defaultEffort: "max",
  },
];

export const ROUTES = FALLBACK_ROUTES;

let activeRoutes: readonly BedrockModelRoute[] | null = null;
let routeIndex = buildIndex(FALLBACK_ROUTES);
let diskLoader: (() => readonly BedrockModelRoute[] | null) | null = null;

function buildIndex(routes: readonly BedrockModelRoute[]): Map<string, BedrockModelRoute> {
  return new Map(routes.map((route) => [route.id, route]));
}

export function registerBedrockCacheLoader(
  loader: () => readonly BedrockModelRoute[] | null,
): void {
  diskLoader = loader;
}

export function setVerifiedRoutes(routes: readonly BedrockModelRoute[] | null): void {
  activeRoutes = routes && routes.length > 0 ? routes : null;
  routeIndex = buildIndex(activeRoutes ?? FALLBACK_ROUTES);
}

function currentRoutes(): readonly BedrockModelRoute[] {
  if (activeRoutes === null && diskLoader !== null) {
    const cached = diskLoader();
    if (cached && cached.length > 0) {
      activeRoutes = cached;
      routeIndex = buildIndex(cached);
    }
  }
  return activeRoutes ?? FALLBACK_ROUTES;
}

export function findRoute(model: string): BedrockModelRoute | undefined {
  currentRoutes();
  return routeIndex.get(model) ?? routeIndex.get(parseModelId(model).base);
}

export function routeFor(model: string): BedrockModelRoute {
  currentRoutes();
  const base = parseModelId(model).base;
  const route = routeIndex.get(model) ?? routeIndex.get(base);
  if (route) return route;
  const fallback = FALLBACK_ROUTES.find((entry) => entry.id === base);
  if (fallback) return fallback;
  if (QUALIFIED_PROFILE.test(base)) {
    const contextWindow = contextWindowFor(base);
    const { efforts, defaultEffort } = effortSpecFor(base);
    return {
      id: base,
      displayName: base,
      family: familyForProfile(base),
      contextWindow,
      autoCompactTokenLimit: autoCompactLimitFor(contextWindow),
      efforts,
      defaultEffort,
    };
  }
  throw new Error(`Unknown AWS Bedrock model: ${model}`);
}

export function familyFor(model: string): BedrockFamily {
  return routeFor(model).family;
}

export function bedrockProfileId(model: string, region: string): string {
  const route = routeFor(model);
  const base = parseModelId(route.id).base;
  if (QUALIFIED_PROFILE.test(base)) return base;
  if (route.family === "anthropic") return inferenceProfileId(base, region);
  return `${region.startsWith("us-") ? "us" : "global"}.${base}`;
}

export function alternateBedrockProfileId(profileId: string, region: string): string | null {
  const regionalPrefix = inferenceProfilePrefix(region);
  if (regionalPrefix === "global") return null;
  if (profileId.startsWith("global.")) {
    return `${regionalPrefix}.${profileId.slice("global.".length)}`;
  }
  const regionalDot = `${regionalPrefix}.`;
  if (profileId.startsWith(regionalDot)) {
    return `global.${profileId.slice(regionalDot.length)}`;
  }
  return null;
}

export function defaultBedrockModelId(): string {
  const routes = currentRoutes();
  if (routes.some((route) => route.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
  const opus = routes.find(
    (route) =>
      route.id.includes("opus-5-6") ||
      route.id.includes("opus-5-5") ||
      route.id.includes("opus-4-6"),
  );
  return opus?.id ?? routes[0]?.id ?? DEFAULT_MODEL;
}

function toModelEntry(route: BedrockModelRoute): ModelEntry {
  return {
    id: route.id,
    displayName: route.displayName,
    provider: BEDROCK_PROVIDER,
    contextWindow: route.contextWindow,
    autoCompactTokenLimit: route.autoCompactTokenLimit,
    supports1m: route.contextWindow >= CONTEXT_1M,
    efforts: [...route.efforts],
    defaultEffort: route.defaultEffort,
  };
}

export function stripGeoPrefix(profileId: string): string {
  return profileId.replace(QUALIFIED_PROFILE, "");
}

export function runtimeBedrockModel(
  id: string,
  source: "lookup" | "explicit",
): ModelEntry | undefined {
  if (!QUALIFIED_PROFILE.test(id)) return undefined;
  if (source === "explicit") return { ...toModelEntry(routeFor(id)), id };

  const base = stripGeoPrefix(parseModelId(id).base);
  const matching = currentRoutes().find((route) => {
    if (QUALIFIED_PROFILE.test(route.id)) return stripGeoPrefix(route.id) === base;
    return (route.family === "anthropic" ? anthropicProfileName(route.id) : route.id) === base;
  });
  return matching ? { ...toModelEntry(matching), id } : undefined;
}

export function listBedrockModels(): readonly ModelEntry[] {
  return currentRoutes().map(toModelEntry);
}

export const models: readonly ModelEntry[] = FALLBACK_ROUTES.map(toModelEntry);
