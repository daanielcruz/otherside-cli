import { accountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import {
  createVerifiedCatalog,
  verifyCatalogRoutes,
} from "@/engine/providers/_shared/verified-catalog.ts";
import { errorTypeFromHeader } from "@/engine/providers/anthropic/bedrock/errors.ts";
import {
  inferenceProfilePrefix,
  runtimeBaseUrl,
} from "@/engine/providers/anthropic/bedrock/models.ts";
import { BEDROCK_ANTHROPIC_VERSION } from "@/engine/providers/anthropic/bedrock/transport.ts";
import {
  type BedrockCredential,
  credentialsSnapshot,
  isBedrockSsoCredential,
  isUsableBedrockCredential,
} from "@/kernel/storage/credentials.ts";
import {
  autoCompactLimitFor,
  BEDROCK_PROVIDER,
  type BedrockFamily,
  type BedrockModelRoute,
  contextWindowFor,
  effortSpecFor,
  familyForProfile,
  registerBedrockCacheLoader,
  setVerifiedRoutes,
  stripGeoPrefix,
} from "./routes.ts";
import { authorityFor, authorizationHeaders } from "./signing.ts";

interface InferenceProfileSummary {
  inferenceProfileId?: string;
  inferenceProfileName?: string;
  status?: string;
}

const EXPIRED_TYPES: ReadonlySet<string> = new Set(["ExpiredTokenException", "ExpiredToken"]);
const NON_CHAT_PATTERN =
  /embed|rerank|stability\.|twelvelabs\.|upscale|inpaint|outpaint|erase|recolor|sketch|structure|style-transfer|search-replace|remove-background|canvas|reel|titan-image|nova-canvas|nova-reel/i;

const MAX_PAGES = 10;
const FETCH_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_CONCURRENCY = 12;

function isChatProfile(profileId: string): boolean {
  return profileId.length > 0 && !NON_CHAT_PATTERN.test(profileId);
}

function profilePriority(profileId: string, regionalPrefix: string): number {
  if (profileId.startsWith("global.")) return 3;
  if (profileId.startsWith(regionalPrefix)) return 2;
  return 1;
}

function cleanDisplayName(
  rawName: string | undefined,
  profileId: string,
  family: BedrockFamily,
): string {
  const trimmed = (rawName ?? "").trim();
  const base = trimmed
    ? trimmed.replace(/^(US|EU|APAC|GLOBAL|US-GOV)\s+/i, "")
    : stripGeoPrefix(profileId);
  if (family === "anthropic" && !/^anthropic\b/i.test(base)) return `Anthropic ${base}`;
  if (family === "zai" && !/^z\.?ai\b/i.test(base)) return `Z.AI ${base}`;
  return base;
}

/**
 * Turns Bedrock inference-profile summaries into one unified, alphabetically
 * sorted list of chat routes, preferring global profiles over regional ones.
 */
export function routesFromInferenceProfiles(
  summaries: readonly InferenceProfileSummary[],
  region: string,
): BedrockModelRoute[] {
  const regionalPrefix = `${inferenceProfilePrefix(region)}.`;
  const byBase = new Map<string, InferenceProfileSummary>();
  for (const summary of summaries) {
    const id = summary.inferenceProfileId?.trim() ?? "";
    if (!isChatProfile(id)) continue;
    if (summary.status && summary.status !== "ACTIVE") continue;
    const base = stripGeoPrefix(id);
    const existing = byBase.get(base);
    if (!existing) {
      byBase.set(base, summary);
      continue;
    }
    const existingId = existing.inferenceProfileId ?? "";
    if (profilePriority(id, regionalPrefix) > profilePriority(existingId, regionalPrefix)) {
      byBase.set(base, summary);
    }
  }

  const routes: BedrockModelRoute[] = [];
  for (const summary of byBase.values()) {
    const id = summary.inferenceProfileId!.trim();
    const family = familyForProfile(id);
    const contextWindow = contextWindowFor(id);
    const { efforts, defaultEffort } = effortSpecFor(id);
    routes.push({
      id,
      displayName: cleanDisplayName(summary.inferenceProfileName, id, family),
      family,
      contextWindow,
      autoCompactTokenLimit: autoCompactLimitFor(contextWindow),
      efforts,
      defaultEffort,
    });
  }
  routes.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return routes;
}

function controlBaseUrl(region: string): string {
  return `https://bedrock.${region}.amazonaws.com`;
}

export async function fetchBedrockInferenceProfiles(
  credential: BedrockCredential,
  signal?: AbortSignal,
): Promise<InferenceProfileSummary[]> {
  const region = credential.region;
  const summaries: InferenceProfileSummary[] = [];
  let nextToken: string | undefined;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${controlBaseUrl(region)}/inference-profiles`);
    url.searchParams.set("maxResults", "100");
    if (nextToken) url.searchParams.set("nextToken", nextToken);

    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": othersideUserAgent(),
    };
    const get = async (refetch: boolean) => {
      const authority = await authorityFor(credential, refetch);
      const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
      const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return fetch(url, {
        method: "GET",
        redirect: "error",
        signal: merged,
        headers: {
          ...headers,
          ...authorizationHeaders({ authority, method: "GET", region, url, headers, body: "" }),
        },
      });
    };

    let response = await get(false);
    if (
      !response.ok &&
      isBedrockSsoCredential(credential) &&
      EXPIRED_TYPES.has(errorTypeFromHeader(response.headers.get("x-amzn-errortype")))
    ) {
      await response.body?.cancel().catch(() => {});
      response = await get(true);
    }
    if (!response.ok) return [];
    const data = (await response.json()) as {
      inferenceProfileSummaries?: InferenceProfileSummary[];
      nextToken?: string;
    };
    if (Array.isArray(data.inferenceProfileSummaries)) {
      summaries.push(...data.inferenceProfileSummaries);
    }
    nextToken = data.nextToken;
    if (!nextToken) break;
  }
  return summaries;
}

async function probeRouteAccess(
  credential: BedrockCredential,
  route: BedrockModelRoute,
  signal?: AbortSignal,
): Promise<boolean | null> {
  const region = credential.region;
  const isAnthropic = route.family === "anthropic";
  const url = new URL(
    isAnthropic
      ? `${runtimeBaseUrl(region)}/model/${encodeURIComponent(route.id)}/invoke`
      : `${runtimeBaseUrl(region)}/openai/v1/chat/completions`,
  );
  const body = JSON.stringify(
    isAnthropic
      ? {
          anthropic_version: BEDROCK_ANTHROPIC_VERSION,
          max_tokens: 1,
          messages: [{ role: "user", content: [{ type: "text", text: "." }] }],
        }
      : {
          model: route.id,
          max_tokens: 1,
          messages: [{ role: "user", content: "." }],
        },
  );
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": othersideUserAgent(),
  };
  try {
    const authority = await authorityFor(credential, false);
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: merged,
      headers: {
        ...headers,
        ...authorizationHeaders({ authority, method: "POST", region, url, headers, body }),
      },
      body,
    });
    await response.body?.cancel().catch(() => {});
    // 200 means usable; 429 (rate/daily limit) still means the account has access to the model.
    if (response.status >= 500) return null;
    return response.ok || response.status === 429;
  } catch {
    return null;
  }
}

export const bedrockCatalog = createVerifiedCatalog<BedrockCredential, BedrockModelRoute>({
  file: "aws-bedrock-models.json",
  version: 3,
  credential() {
    const credential = credentialsSnapshot()[BEDROCK_PROVIDER];
    return isUsableBedrockCredential(credential) ? credential : null;
  },
  key: (credential) => `${credential.region}:${accountFingerprint(BEDROCK_PROVIDER)}`,
  publish: setVerifiedRoutes,
  async discover(credential, signal) {
    const summaries = await fetchBedrockInferenceProfiles(credential, signal);
    const candidates = routesFromInferenceProfiles(summaries, credential.region);
    return verifyCatalogRoutes(candidates, PROBE_CONCURRENCY, (route) =>
      probeRouteAccess(credential, route, signal),
    );
  },
});

registerBedrockCacheLoader(bedrockCatalog.read);
export const { clear: clearBedrockCatalogCache, refresh: refreshBedrockCatalog } = bedrockCatalog;
