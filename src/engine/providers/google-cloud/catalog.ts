import { googleCloudAccount } from "@/engine/providers/_shared/account-identity.ts";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import {
  createVerifiedCatalog,
  verifyCatalogRoutes,
} from "@/engine/providers/_shared/verified-catalog.ts";
import {
  credentialsSnapshot,
  type GoogleCloudCredential,
  type GoogleCloudProjectCreds,
  isGoogleCloudApiKeyCredential,
  isUsableGoogleCloudCredential,
} from "@/kernel/storage/credentials.ts";
import { listStudioModels, type StudioModelEntry } from "./ai-studio.ts";
import { cloudAccessToken } from "./auth.ts";
import {
  autoCompactLimitFor,
  CLOUD_PROVIDER,
  type CloudModelRoute,
  contextWindowForModel,
  effortSpecForModel,
  formatCloudDisplayName,
  protocolForModel,
  registerGoogleCloudCacheLoader,
  setVerifiedGoogleCloudRoutes,
} from "./routes.ts";

export interface PublisherModelEntry {
  publisher: string;
  id: string;
}

const FETCH_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 12_000;
const PROBE_CONCURRENCY = 10;
const MAX_PAGES = 5;

const GLOBAL_PUBLISHERS = ["google", "anthropic"] as const;
const REGIONAL_PUBLISHERS = ["meta", "deepseek-ai", "zai-org", "openai"] as const;

const NON_CHAT_GOOGLE =
  /embed|tts|image|transcribe|live|nano-banana|omni|computer-use|gemini-1\.|gemini-2\.0|-exp-/i;
const NON_CHAT_STUDIO = /audio|robotics/i;
const STUDIO_CHAT_MODEL = /^gemini-[a-z0-9][a-z0-9._-]*$/i;
const NON_CHAT_PARTNER = /ocr|embed|image|whisper|clip|guard|sam3|retinanet|rcnn/i;
const HARD_QUOTA_PATTERN = /quota exceeded/i;

function isChatCandidate(publisher: string, id: string): boolean {
  if (!id) return false;
  if (publisher === "google") return /^gemini-/i.test(id) && !NON_CHAT_GOOGLE.test(id);
  if (publisher === "anthropic") return /^claude-/i.test(id);
  if (publisher === "meta") return /^muse-/i.test(id) || /-maas$/i.test(id);
  return /-maas$/i.test(id) && !NON_CHAT_PARTNER.test(id);
}

/**
 * Turns discovered Model Garden publisher entries into one unified,
 * alphabetically sorted list of chat routes.
 */
export function routesFromPublisherModels(
  entries: readonly PublisherModelEntry[],
): CloudModelRoute[] {
  const seen = new Set<string>();
  const routes: CloudModelRoute[] = [];
  for (const entry of entries) {
    const id = entry.id.trim();
    const publisher = entry.publisher.trim();
    if (!isChatCandidate(publisher, id) || seen.has(id)) continue;
    seen.add(id);
    const protocol = protocolForModel(publisher, id);
    const contextWindow = contextWindowForModel(publisher, id);
    const { efforts, defaultEffort } = effortSpecForModel(publisher, id);
    routes.push({
      id,
      displayName: formatCloudDisplayName(publisher, id),
      publisher,
      protocol,
      contextWindow,
      autoCompactTokenLimit: autoCompactLimitFor(contextWindow),
      ...(protocol === "google" ? { supportsPdf: true as const } : {}),
      efforts,
      defaultEffort,
    });
  }
  routes.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return routes;
}

function isStudioChatModel(entry: StudioModelEntry): boolean {
  return (
    entry.generationMethods.includes("generateContent") &&
    entry.inputTokenLimit > 0 &&
    STUDIO_CHAT_MODEL.test(entry.id) &&
    !NON_CHAT_GOOGLE.test(entry.id) &&
    !NON_CHAT_STUDIO.test(entry.id)
  );
}

/**
 * Turns an AI Studio model listing into the Gemini chat routes the key can
 * call: models that generate content, are named gemini-*, and are not an
 * embedding, speech, image, live, audio, robotics or computer-use variant.
 */
export function routesFromStudioModels(entries: readonly StudioModelEntry[]): CloudModelRoute[] {
  const seen = new Set<string>();
  const routes: CloudModelRoute[] = [];
  for (const entry of entries) {
    if (!isStudioChatModel(entry) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const { efforts, defaultEffort } = effortSpecForModel("google", entry.id);
    routes.push({
      id: entry.id,
      displayName: formatCloudDisplayName("google", entry.id),
      publisher: "google",
      protocol: "google",
      contextWindow: entry.inputTokenLimit,
      autoCompactTokenLimit: autoCompactLimitFor(entry.inputTokenLimit),
      supportsPdf: true,
      efforts,
      defaultEffort,
    });
  }
  routes.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return routes;
}

async function fetchPublisherModels(
  host: string,
  publisher: string,
  project: string,
  token: string,
  signal?: AbortSignal,
): Promise<PublisherModelEntry[]> {
  const entries: PublisherModelEntry[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`${host}/v1beta1/publishers/${publisher}/models`);
    url.searchParams.set("pageSize", "100");
    url.searchParams.set("view", "PUBLISHER_MODEL_VIEW_BASIC");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: merged,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Goog-User-Project": project,
        Accept: "application/json",
        "User-Agent": othersideUserAgent(),
      },
    });
    if (!response.ok) return [];
    const data = (await response.json()) as {
      publisherModels?: Array<{ name?: string }>;
      nextPageToken?: string;
    };
    for (const model of data.publisherModels ?? []) {
      const id = model.name?.split("/").pop()?.trim() ?? "";
      if (id) entries.push({ publisher, id });
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return entries;
}

async function fetchAllPublisherModels(
  project: string,
  token: string,
  signal?: AbortSignal,
): Promise<PublisherModelEntry[]> {
  const tasks = [
    ...GLOBAL_PUBLISHERS.map((pub) =>
      fetchPublisherModels("https://aiplatform.googleapis.com", pub, project, token, signal).catch(
        () => [] as PublisherModelEntry[],
      ),
    ),
    ...REGIONAL_PUBLISHERS.map((pub) =>
      fetchPublisherModels(
        "https://us-central1-aiplatform.googleapis.com",
        pub,
        project,
        token,
        signal,
      ).catch(() => [] as PublisherModelEntry[]),
    ),
  ];
  return (await Promise.all(tasks)).flat();
}

async function probeRouteAccess(
  project: string,
  token: string,
  route: CloudModelRoute,
  signal?: AbortSignal,
): Promise<boolean | null> {
  const root = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(project)}/locations/global`;
  let url: string;
  let body: unknown;
  switch (route.protocol) {
    case "google":
      // countTokens verifies model availability in <1s with zero output token cost.
      url = `${root}/publishers/google/models/${route.id}:countTokens`;
      body = { contents: [{ role: "user", parts: [{ text: "." }] }] };
      break;
    case "anthropic":
      url = `${root}/publishers/anthropic/models/${route.id}:rawPredict`;
      body = {
        anthropic_version: "vertex-2023-10-16",
        max_tokens: 1,
        messages: [{ role: "user", content: "." }],
      };
      break;
    case "meta":
      url = `${root}/publishers/meta/v1/responses`;
      body = {
        model: route.id,
        store: false,
        max_output_tokens: 16,
        reasoning: { effort: "low" },
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "." }] }],
      };
      break;
    case "openai":
      url = `${root}/endpoints/openapi/chat/completions`;
      body = {
        model: `${route.publisher}/${route.id}`,
        max_tokens: 1,
        messages: [{ role: "user", content: "." }],
      };
      break;
  }
  try {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: merged,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Goog-User-Project": project,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": othersideUserAgent(),
      },
      body: JSON.stringify(body),
    });
    if (response.ok) {
      await response.body?.cancel().catch(() => {});
      return true;
    }
    if (response.status === 429) {
      const text = await response.text().catch(() => "");
      // Burst rate limit means the model is enabled; project quota-zero errors mean it is not.
      return !HARD_QUOTA_PATTERN.test(text);
    }
    await response.body?.cancel().catch(() => {});
    return response.status >= 500 ? null : false;
  } catch {
    return null;
  }
}

async function discoverProjectRoutes(
  credential: GoogleCloudProjectCreds,
  signal?: AbortSignal,
): Promise<CloudModelRoute[] | null> {
  const token = await cloudAccessToken(credential.account, signal);
  const entries = await fetchAllPublisherModels(credential.project, token, signal);
  const candidates = routesFromPublisherModels(entries);
  return verifyCatalogRoutes(candidates, PROBE_CONCURRENCY, (route) =>
    probeRouteAccess(credential.project, token, route, signal),
  );
}

export const googleCloudCatalog = createVerifiedCatalog<GoogleCloudCredential, CloudModelRoute>({
  file: "google-cloud-models.json",
  version: 1,
  credential() {
    const credential = credentialsSnapshot()[CLOUD_PROVIDER];
    return isUsableGoogleCloudCredential(credential) ? credential : null;
  },
  key: (credential) =>
    isGoogleCloudApiKeyCredential(credential)
      ? googleCloudAccount(credential)
      : `${credential.project}:${credential.account}`,
  publish: setVerifiedGoogleCloudRoutes,
  async discover(credential, signal) {
    if (isGoogleCloudApiKeyCredential(credential)) {
      return routesFromStudioModels(await listStudioModels(credential.apiKey, signal));
    }
    return discoverProjectRoutes(credential, signal);
  },
});

registerGoogleCloudCacheLoader(googleCloudCatalog.read);
export const { clear: clearGoogleCloudCatalogCache, refresh: refreshGoogleCloudCatalog } =
  googleCloudCatalog;
