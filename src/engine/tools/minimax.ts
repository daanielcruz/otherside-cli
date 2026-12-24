import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { requestSigning } from "@/engine/providers/minimax/auth.ts";
import { API_SEARCH_URL, authHeader } from "@/engine/providers/minimax/fingerprint.ts";
import { searchFallback, webSearchFallbackLabel } from "@/engine/tools/websearch/fallback.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  dedupeByUrl,
  filterResults,
  type WebSearchHit,
  type WebSearchInput,
  type WebSearchPayload,
} from "./common.ts";

const SEARCH_MAX_RESULTS = 10;
const SEARCH_PATH = "minimax /v1/coding_plan/search";

export async function searchMinimax(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  const started = Date.now();
  ctx.abortSignal?.throwIfAborted();
  try {
    const { apiKey, connection } = await requestSigning(ctx);
    ctx.abortSignal?.throwIfAborted();
    const response = await fetch(API_SEARCH_URL, {
      ...connection,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeader(apiKey),
      },
      body: JSON.stringify({ q: input.query }),
      ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    });
    const hits = await readSearchResults(response);
    return {
      query: input.query,
      provider: ctx.provider,
      results: dedupeByUrl(filterResults(hits, input.allowedDomains, input.blockedDomains)).slice(
        0,
        SEARCH_MAX_RESULTS,
      ),
      durationSeconds: (Date.now() - started) / 1000,
    };
  } catch (error) {
    ctx.abortSignal?.throwIfAborted();
    if (!(error instanceof ProviderHttpError)) throw error;
    const classified = resolveProviderError({ provider: "minimax", error });
    if (classified.class !== "auth" && classified.failure !== "model_unavailable") throw error;
    const fallback = await searchFallback(input, ctx);
    const label = webSearchFallbackLabel(
      fallback.provider === ctx.provider ? "duckduckgo" : fallback.provider,
    );
    return {
      ...fallback,
      results: [
        `MiniMax web search is not available to this account; using ${label} for this search.`,
        ...fallback.results,
      ],
      durationSeconds: (Date.now() - started) / 1000,
    };
  }
}

async function readSearchResults(response: Response): Promise<WebSearchHit[]> {
  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    if (response.ok) throw new Error("MiniMax web search returned a response that is not JSON");
  }
  const status = isRecord(payload) && isRecord(payload.base_resp) ? payload.base_resp : null;
  const failedStatus = typeof status?.status_code === "number" && status.status_code !== 0;
  if (!response.ok || failedStatus || (isRecord(payload) && isRecord(payload.error))) {
    throw new ProviderHttpError({
      provider: SEARCH_PATH,
      status: response.status,
      body: text,
      headers: response.headers,
    });
  }
  if (!isRecord(payload)) throw new Error("MiniMax web search returned an invalid response");
  if (payload.organic === undefined || payload.organic === null) return [];
  if (!Array.isArray(payload.organic)) {
    throw new Error("MiniMax web search returned an invalid results list");
  }
  return payload.organic.flatMap((value: unknown) => {
    const hit = searchHit(value);
    return hit ? [hit] : [];
  });
}

function searchHit(value: unknown): WebSearchHit | null {
  if (!isRecord(value) || typeof value.link !== "string") return null;
  try {
    const url = new URL(value.link);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return {
    title: typeof value.title === "string" && value.title.length > 0 ? value.title : value.link,
    url: value.link,
    ...(typeof value.snippet === "string" ? { snippet: value.snippet } : {}),
    ...(typeof value.date === "string" ? { date: value.date } : {}),
  };
}
