import { providerEndpoint } from "@/devtools/config.ts";
import {
  formatProviderError,
  resolveProviderError,
} from "@/engine/providers/_shared/provider-error.ts";
import { requestSigning } from "@/engine/providers/kimi/auth.ts";
import { fingerprint } from "@/engine/providers/kimi/fingerprint.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  dedupeByUrl,
  filterResults,
  type WebSearchInput,
  type WebSearchPayload,
  type WebSearchSource,
} from "./common.ts";

const DEFAULT_SEARCH_URL = "https://api.kimi.com/coding/v1/search";

export async function searchKimi(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  const started = Date.now();
  ctx.abortSignal?.throwIfAborted();
  const { apiKey, connection } = await requestSigning(ctx);
  ctx.abortSignal?.throwIfAborted();
  const fp = fingerprint(ctx);
  const response = await fetch(providerEndpoint("kimi", "search", DEFAULT_SEARCH_URL), {
    ...connection,
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": fp.userAgent,
      "X-Msh-Tool-Call-Id": input.toolUseId ?? uuidv4(),
      ...fp.extraHeaders,
    },
    body: JSON.stringify({
      text_query: input.query,
      limit: 5,
      enable_page_crawling: input.mode === "extended",
      timeout_seconds: 30,
    }),
    ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
  });
  const text = await response.text();
  ctx.abortSignal?.throwIfAborted();
  if (response.status !== 200) {
    const body = text.replaceAll(apiKey, "[redacted]");
    const classified = resolveProviderError({
      provider: "kimi",
      status: response.status,
      body,
      headers: response.headers,
    });
    const error = new ProviderHttpError({
      provider: "kimi web search",
      status: response.status,
      body,
      headers: response.headers,
      quotaExhausted: classified.class === "quota_exhausted",
      quotaResetEpochMs: classified.quotaResetEpochMs ?? null,
    });
    error.message = `WebSearch (kimi) HTTP ${response.status}: ${formatProviderError(classified)}`;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Kimi web search returned invalid JSON");
  }
  const sources = dedupeByUrl(
    filterResults(parseSearchResults(value), input.allowedDomains, input.blockedDomains),
  );
  return {
    query: input.query,
    provider: ctx.provider,
    results:
      sources.length > 0
        ? [
            ...sources.map(
              (source) =>
                `Title: ${source.title}\nDate: ${source.date ?? ""}\nURL: ${source.url}\nSummary: ${source.snippet ?? ""}`,
            ),
            { content: sources },
          ]
        : [{ content: [] }],
    sources,
    searchCount: 1,
    durationSeconds: (Date.now() - started) / 1000,
  };
}

function parseSearchResults(value: unknown): WebSearchSource[] {
  if (!isRecord(value) || !Array.isArray(value.search_results)) {
    throw new Error("Kimi web search returned malformed response: missing search_results array");
  }
  return value.search_results.map((result: unknown) => {
    if (
      !isRecord(result) ||
      typeof result.title !== "string" ||
      typeof result.url !== "string" ||
      typeof result.snippet !== "string"
    ) {
      throw new Error("Kimi web search returned malformed result: invalid title, url or snippet");
    }
    try {
      const url = new URL(result.url);
      if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error("Invalid protocol");
    } catch {
      throw new Error("Kimi web search returned malformed result: invalid URL");
    }
    if (result.date !== undefined && typeof result.date !== "string") {
      throw new Error("Kimi web search returned malformed result: invalid date");
    }
    return {
      title: result.title || result.url,
      url: result.url,
      ...(result.snippet ? { snippet: result.snippet } : {}),
      ...(result.date ? { date: result.date } : {}),
    };
  });
}
