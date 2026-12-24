import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { routeFor } from "./routes.ts";

const STUDIO_ROOT = "https://generativelanguage.googleapis.com/v1beta";
const FETCH_TIMEOUT_MS = 15_000;
const LISTING_PAGE_SIZE = 1000;
const MAX_PAGES = 5;
const REFUSED_KEY_STATUSES: ReadonlySet<number> = new Set([400, 401, 403]);
// Gemini 1 and 2 models take a thinking budget; the API refuses a thinking level for them.
const BUDGET_THINKING_MODEL = /^gemini-[12][.-]/i;

export interface StudioModelEntry {
  id: string;
  /** The model's input limit, 0 when the listing names none. */
  inputTokenLimit: number;
  generationMethods: readonly string[];
}

interface StudioPage {
  models: StudioModelEntry[];
  nextPageToken: string | undefined;
}

export function studioHeaders(apiKey: string): Record<string, string> {
  return { "x-goog-api-key": apiKey };
}

export function studioEndpoint(model: string): string {
  const route = routeFor(model);
  if (route.protocol !== "google") {
    throw new Error(
      `${route.displayName} needs a Google Cloud project sign-in; a Gemini API key serves Gemini models only.`,
    );
  }
  return `${STUDIO_ROOT}/models/${route.id}:streamGenerateContent?alt=sse`;
}

/**
 * The API takes `thinkingLevel` up to HIGH and only for Gemini 3 and newer
 * models, so the level the project endpoint accepts is adapted here.
 */
export function studioWireBody(model: string, body: unknown): unknown {
  if (!isRecord(body) || !isRecord(body.generationConfig)) return body;
  const { generationConfig } = body;
  const thinking = generationConfig.thinkingConfig;
  if (!isRecord(thinking) || typeof thinking.thinkingLevel !== "string") return body;
  const { thinkingLevel, ...kept } = thinking;
  const level = thinkingLevel === "XHIGH" ? "HIGH" : thinkingLevel;
  const thinkingConfig = BUDGET_THINKING_MODEL.test(model)
    ? kept
    : { ...kept, thinkingLevel: level };
  return { ...body, generationConfig: { ...generationConfig, thinkingConfig } };
}

function refusalMessage(status: number): string {
  if (REFUSED_KEY_STATUSES.has(status)) {
    return "Google AI Studio did not accept this API key. Check the key and that the Gemini API is enabled for its project.";
  }
  return `Google AI Studio could not check the API key (HTTP ${status}).`;
}

function entryOf(value: unknown): StudioModelEntry | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  const id = value.name.replace(/^models\//, "").trim();
  if (!id) return null;
  const methods = Array.isArray(value.supportedGenerationMethods)
    ? value.supportedGenerationMethods.filter((method) => typeof method === "string")
    : [];
  const limit = value.inputTokenLimit;
  return {
    id,
    inputTokenLimit: typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : 0,
    generationMethods: methods,
  };
}

async function readStudioPage(
  apiKey: string,
  query: { pageSize: number; pageToken?: string },
  signal?: AbortSignal,
): Promise<StudioPage> {
  const url = new URL(`${STUDIO_ROOT}/models`);
  url.searchParams.set("pageSize", String(query.pageSize));
  if (query.pageToken) url.searchParams.set("pageToken", query.pageToken);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        ...studioHeaders(apiKey),
        Accept: "application/json",
        "User-Agent": othersideUserAgent(),
      },
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(
      "Could not reach Google AI Studio to check the API key. Check your connection and try again.",
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(refusalMessage(response.status));
  }
  const data: unknown = await response.json().catch(() => null);
  if (!isRecord(data))
    throw new Error("Google AI Studio returned a model list that cannot be read.");
  const listed = Array.isArray(data.models) ? data.models : [];
  return {
    models: listed.flatMap((value) => entryOf(value) ?? []),
    nextPageToken:
      typeof data.nextPageToken === "string" && data.nextPageToken ? data.nextPageToken : undefined,
  };
}

/** Accepts a key once the API lists models for it; a refused key or an unreachable API throws. */
export async function checkStudioKey(apiKey: string, signal?: AbortSignal): Promise<void> {
  await readStudioPage(apiKey, { pageSize: 1 }, signal);
}

export async function listStudioModels(
  apiKey: string,
  signal?: AbortSignal,
): Promise<StudioModelEntry[]> {
  const entries: StudioModelEntry[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const next = await readStudioPage(
      apiKey,
      { pageSize: LISTING_PAGE_SIZE, ...(pageToken ? { pageToken } : {}) },
      signal,
    );
    entries.push(...next.models);
    pageToken = next.nextPageToken;
    if (!pageToken) break;
  }
  return entries;
}
