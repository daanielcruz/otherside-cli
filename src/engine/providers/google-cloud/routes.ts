import type { ModelEntry } from "@/engine/model/catalog.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { usesGeminiApiKey } from "./lane.ts";

export const CLOUD_PROVIDER = "google-cloud" as const;
export const DEFAULT_MODEL = "gemini-4-neon";

export type CloudProtocol = "google" | "meta" | "anthropic" | "openai";

export interface CloudModelRoute {
  readonly id: string;
  readonly displayName: string;
  readonly publisher: string;
  readonly protocol: CloudProtocol;
  readonly contextWindow: number;
  readonly autoCompactTokenLimit: number;
  readonly supportsPdf?: true;
  readonly efforts: readonly EffortLevel[];
  readonly defaultEffort: EffortLevel | null;
}

const CONTEXT_1M_BINARY = 1_048_576;
const COMPACT_1M_BINARY = 1_015_576;
const CONTEXT_1M = 1_000_000;
const COMPACT_1M = 967_000;
const CONTEXT_200K = 200_000;
const COMPACT_HEADROOM_TOKENS = 20_000;

const XHIGH_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"];
const HIGH_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high"];
const OPUS_46_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "max"];
const FULL_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export function protocolForModel(publisher: string, id: string): CloudProtocol {
  if (publisher === "google") return "google";
  if (publisher === "anthropic") return "anthropic";
  if (publisher === "meta" && id.toLowerCase().startsWith("muse-")) return "meta";
  return "openai";
}

export function effortSpecForModel(
  publisher: string,
  id: string,
): {
  efforts: readonly EffortLevel[];
  defaultEffort: EffortLevel | null;
} {
  const lower = id.toLowerCase();
  if (publisher === "google") {
    if (lower.includes("gemini-4-neon")) return { efforts: XHIGH_EFFORTS, defaultEffort: "high" };
    if (lower.includes("gemini-4-hydrogen")) {
      return { efforts: XHIGH_EFFORTS, defaultEffort: "high" };
    }
    if (
      lower.startsWith("gemini-4") ||
      lower.startsWith("gemini-3") ||
      lower.startsWith("gemini-2.5")
    ) {
      return { efforts: HIGH_EFFORTS, defaultEffort: "medium" };
    }
    return { efforts: [], defaultEffort: null };
  }
  if (publisher === "meta") {
    if (lower.startsWith("muse-")) return { efforts: XHIGH_EFFORTS, defaultEffort: "medium" };
    return { efforts: [], defaultEffort: null };
  }
  if (publisher === "anthropic") {
    if (lower.includes("claude-fable-5")) return { efforts: FULL_EFFORTS, defaultEffort: "medium" };
    if (
      lower.includes("claude-opus-5") ||
      lower.includes("claude-sonnet-5") ||
      lower.includes("claude-haiku-5") ||
      lower.includes("claude-opus-4-8") ||
      lower.includes("claude-opus-4-7")
    ) {
      return { efforts: FULL_EFFORTS, defaultEffort: "high" };
    }
    if (lower.includes("claude-opus-4-6") || lower.includes("claude-sonnet-4-6")) {
      return { efforts: OPUS_46_EFFORTS, defaultEffort: "high" };
    }
    return { efforts: [], defaultEffort: null };
  }
  if (publisher === "deepseek-ai") {
    if (lower.includes("deepseek-v4") || lower.includes("deepseek-r1")) {
      return { efforts: FULL_EFFORTS, defaultEffort: "medium" };
    }
    return { efforts: [], defaultEffort: null };
  }
  if (publisher === "zai-org" || publisher === "openai") {
    return { efforts: HIGH_EFFORTS, defaultEffort: "medium" };
  }
  return { efforts: [], defaultEffort: null };
}

export function contextWindowForModel(publisher: string, id: string): number {
  const lower = id.toLowerCase();
  if (publisher === "google") return CONTEXT_1M_BINARY;
  if (publisher === "meta" && lower.startsWith("muse-")) return CONTEXT_1M_BINARY;
  if (publisher === "deepseek-ai" && lower.includes("deepseek-v4")) return CONTEXT_1M_BINARY;
  if (publisher === "anthropic") {
    if (
      lower.includes("claude-opus-5") ||
      lower.includes("claude-sonnet-5") ||
      lower.includes("claude-haiku-5") ||
      lower.includes("claude-fable-5") ||
      lower.includes("claude-opus-4-8") ||
      lower.includes("claude-opus-4-7") ||
      lower.includes("claude-opus-4-6") ||
      lower.includes("claude-sonnet-4-6")
    ) {
      return CONTEXT_1M;
    }
    return CONTEXT_200K;
  }
  return CONTEXT_200K;
}

export function autoCompactLimitFor(contextWindow: number): number {
  if (contextWindow >= CONTEXT_1M_BINARY) return COMPACT_1M_BINARY;
  if (contextWindow >= CONTEXT_1M) return COMPACT_1M;
  return contextWindow - COMPACT_HEADROOM_TOKENS;
}

const VENDOR_LABELS: Readonly<Record<string, string>> = {
  google: "Google",
  meta: "Meta",
  anthropic: "Anthropic",
  "deepseek-ai": "DeepSeek",
  "zai-org": "Z.AI",
  openai: "OpenAI",
};

const ACRONYMS: Readonly<Record<string, string>> = {
  glm: "GLM",
  gpt: "GPT",
  oss: "OSS",
  maas: "MaaS",
  deepseek: "DeepSeek",
};

export function formatCloudDisplayName(publisher: string, id: string): string {
  const cleanId = id.replace(/-maas$/i, "");
  const parts = cleanId.split("-").map((part) => {
    const lower = part.toLowerCase();
    if (ACRONYMS[lower]) return ACRONYMS[lower];
    if (/^\d/.test(part)) return part;
    return part.charAt(0).toUpperCase() + part.slice(1);
  });
  const label = parts.join(" ");
  const vendor = VENDOR_LABELS[publisher];
  if (!vendor) return label;
  if (label.toLowerCase().startsWith(vendor.toLowerCase())) return label;
  return `${vendor} ${label}`;
}

export const FALLBACK_ROUTES: readonly CloudModelRoute[] = [
  {
    id: DEFAULT_MODEL,
    displayName: "Google Gemini 4 Neon",
    publisher: "google",
    protocol: "google",
    contextWindow: CONTEXT_1M_BINARY,
    autoCompactTokenLimit: COMPACT_1M_BINARY,
    supportsPdf: true,
    efforts: XHIGH_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "muse-wonder-1.0",
    displayName: "Meta Muse Wonder 1.0",
    publisher: "meta",
    protocol: "meta",
    contextWindow: CONTEXT_1M_BINARY,
    autoCompactTokenLimit: COMPACT_1M_BINARY,
    efforts: XHIGH_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gemini-4-carbon",
    displayName: "Google Gemini 4 Carbon",
    publisher: "google",
    protocol: "google",
    contextWindow: CONTEXT_1M_BINARY,
    autoCompactTokenLimit: COMPACT_1M_BINARY,
    supportsPdf: true,
    efforts: HIGH_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "gemini-3.5-flash",
    displayName: "Google Gemini 3.5 Flash",
    publisher: "google",
    protocol: "google",
    contextWindow: CONTEXT_1M_BINARY,
    autoCompactTokenLimit: COMPACT_1M_BINARY,
    supportsPdf: true,
    efforts: HIGH_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "claude-opus-5-6",
    displayName: "Anthropic Claude Opus 5.6",
    publisher: "anthropic",
    protocol: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: FULL_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "claude-opus-5-5",
    displayName: "Anthropic Claude Opus 5.5",
    publisher: "anthropic",
    protocol: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-fable-5-2",
    displayName: "Anthropic Claude Fable 5.2",
    publisher: "anthropic",
    protocol: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: FULL_EFFORTS,
    defaultEffort: "medium",
  },
  {
    id: "claude-sonnet-5-6",
    displayName: "Anthropic Claude Sonnet 5.6",
    publisher: "anthropic",
    protocol: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "Anthropic Claude Sonnet 5.5",
    publisher: "anthropic",
    protocol: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "claude-haiku-5-5",
    displayName: "Anthropic Claude Haiku 5.5",
    publisher: "anthropic",
    protocol: "anthropic",
    contextWindow: CONTEXT_1M,
    autoCompactTokenLimit: COMPACT_1M,
    efforts: FULL_EFFORTS,
    defaultEffort: "high",
  },
  {
    id: "deepseek-v4.1-flash-1017-maas",
    displayName: "DeepSeek V4.1 Flash 1017",
    publisher: "deepseek-ai",
    protocol: "openai",
    contextWindow: CONTEXT_1M_BINARY,
    autoCompactTokenLimit: COMPACT_1M_BINARY,
    efforts: FULL_EFFORTS,
    defaultEffort: "medium",
  },
];

export const ROUTES = FALLBACK_ROUTES;

const FALLBACK_INDEX = buildIndex(FALLBACK_ROUTES);
const GEMINI_FALLBACK_ROUTES = FALLBACK_ROUTES.filter((route) => route.protocol === "google");
const GEMINI_FALLBACK_INDEX = buildIndex(GEMINI_FALLBACK_ROUTES);

let activeRoutes: readonly CloudModelRoute[] | null = null;
let activeIndex: Map<string, CloudModelRoute> | null = null;
let diskLoader: (() => readonly CloudModelRoute[] | null) | null = null;

function buildIndex(routes: readonly CloudModelRoute[]): Map<string, CloudModelRoute> {
  return new Map(routes.map((route) => [route.id, route]));
}

/** The built-in routes of the sign-in in use: a Gemini API key serves Gemini models only. */
function fallbackRoutes(): readonly CloudModelRoute[] {
  return usesGeminiApiKey() ? GEMINI_FALLBACK_ROUTES : FALLBACK_ROUTES;
}

function fallbackIndex(): Map<string, CloudModelRoute> {
  return usesGeminiApiKey() ? GEMINI_FALLBACK_INDEX : FALLBACK_INDEX;
}

export function registerGoogleCloudCacheLoader(
  loader: () => readonly CloudModelRoute[] | null,
): void {
  diskLoader = loader;
}

export function setVerifiedGoogleCloudRoutes(routes: readonly CloudModelRoute[] | null): void {
  activeRoutes = routes && routes.length > 0 ? routes : null;
  activeIndex = activeRoutes ? buildIndex(activeRoutes) : null;
}

function currentRoutes(): readonly CloudModelRoute[] {
  if (activeRoutes === null && diskLoader !== null) {
    const cached = diskLoader();
    if (cached && cached.length > 0) setVerifiedGoogleCloudRoutes(cached);
  }
  return activeRoutes ?? fallbackRoutes();
}

export function findRoute(model: string): CloudModelRoute | undefined {
  currentRoutes();
  return (activeIndex ?? fallbackIndex()).get(model);
}

export function routeFor(model: string): CloudModelRoute {
  const route = findRoute(model) ?? fallbackIndex().get(model);
  if (route) return route;
  throw new Error(`Unknown Google Cloud model: ${model}`);
}

export function protocolFor(model: string): CloudProtocol {
  return routeFor(model).protocol;
}

export function defaultGoogleCloudModelId(): string {
  const routes = currentRoutes();
  if (routes.some((route) => route.id === DEFAULT_MODEL)) return DEFAULT_MODEL;
  return routes[0]?.id ?? DEFAULT_MODEL;
}

function toModelEntry(route: CloudModelRoute): ModelEntry {
  return {
    id: route.id,
    displayName: route.displayName,
    provider: CLOUD_PROVIDER,
    contextWindow: route.contextWindow,
    autoCompactTokenLimit: route.autoCompactTokenLimit,
    supports1m: route.contextWindow >= CONTEXT_1M,
    ...(route.supportsPdf ? { supportsPdf: true } : {}),
    efforts: [...route.efforts],
    defaultEffort: route.defaultEffort,
  };
}

export function listGoogleCloudModels(): readonly ModelEntry[] {
  return currentRoutes().map(toModelEntry);
}

export const models: readonly ModelEntry[] = FALLBACK_ROUTES.map(toModelEntry);

export function cloudEndpoint(project: string, model: string): string {
  const route = routeFor(model);
  const root = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(project)}/locations/global`;
  switch (route.protocol) {
    case "google":
      return `${root}/publishers/google/models/${route.id}:streamGenerateContent?alt=sse`;
    case "meta":
      return `${root}/publishers/meta/v1/responses`;
    case "anthropic":
      return `${root}/publishers/anthropic/models/${route.id}:streamRawPredict`;
    case "openai":
      return `${root}/endpoints/openapi/chat/completions`;
  }
}
