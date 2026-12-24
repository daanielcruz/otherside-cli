import { providerEndpoint } from "@/devtools/config.ts";
import { parseModelId } from "@/engine/model/catalog.ts";
import { isDeepseekV4 } from "@/engine/model/facts/model-family.ts";
import { userIdMetadata } from "@/engine/providers/_shared/anthropic-compat-wire.ts";
import { applyAnthropicModelEnvelope } from "@/engine/providers/anthropic/translate.ts";
import { requestSigning } from "@/engine/providers/deepseek/auth.ts";
import {
  API_MESSAGES_URL,
  authHeader,
  fingerprint,
} from "@/engine/providers/deepseek/fingerprint.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  dedupeByUrl,
  filterResults,
  messagesSearchTool,
  readSearchStream,
  type WebSearchHit,
  type WebSearchInput,
  type WebSearchPayload,
} from "./websearch/common.ts";

const DEFAULT_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";
const MAX_QUERY_CODE_POINTS = 128;

export interface DeepseekSearchHit extends WebSearchHit {
  summary?: string;
  snippet?: string;
}

function searchRequest(
  input: WebSearchInput,
  ctx: RequestContext,
): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const { base } = parseModelId(ctx.model);
  if (!input.fallbackFor && isDeepseekV4(base)) {
    const fp = fingerprint(ctx);
    const body: Record<string, unknown> = {
      model: base,
      system: [{ type: "text", text: "You are an assistant for performing a web search tool use" }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: `Perform a web search for the query: ${input.query}` }],
        },
      ],
      tools: [messagesSearchTool(input)],
      tool_choice: { type: "auto" },
      metadata: { user_id: userIdMetadata(ctx.sessionId) },
      output_config: {},
      stream: true,
    };
    applyAnthropicModelEnvelope(body, ctx);
    return {
      url: API_MESSAGES_URL,
      headers: { Accept: "text/event-stream", "User-Agent": fp.userAgent, ...fp.extraHeaders },
      body,
    };
  }

  // REST is a separate paid service, never a retry for a Messages search.
  const queryCodePoints = Array.from(input.query).length;
  if (queryCodePoints > MAX_QUERY_CODE_POINTS) {
    throw new Error(
      `deepseek web_search query exceeds ${MAX_QUERY_CODE_POINTS} characters (${queryCodePoints}); shorten the query`,
    );
  }

  return {
    url: providerEndpoint("deepseek", "search", DEFAULT_SEARCH_URL),
    headers: { Accept: "application/json" },
    body: { query: input.query },
  };
}

export async function searchDeepseek(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  const started = Date.now();
  const request = searchRequest(input, ctx);
  const { apiKey, connection } = await requestSigning(ctx);
  ctx.abortSignal?.throwIfAborted();
  const resp = await fetch(request.url, {
    ...connection,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...request.headers,
      ...authHeader(apiKey),
    },
    ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    body: JSON.stringify(request.body),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    ctx.abortSignal?.throwIfAborted();
    throw new Error(
      `deepseek web_search returned HTTP ${resp.status}: ${truncateEllipsis(text.replaceAll(apiKey, "[redacted]"), 500)}`,
    );
  }

  const result =
    request.body.stream === true
      ? await readMessagesSearch(resp, input)
      : await readRestSearch(resp, input, ctx, apiKey);
  return {
    query: input.query,
    provider: ctx.provider,
    ...result,
    durationSeconds: (Date.now() - started) / 1000,
  };
}

async function readMessagesSearch(resp: Response, input: WebSearchInput) {
  const result = await readSearchStream(resp, input, { requireResults: true });
  // DeepSeek can ignore both domain lists and cite excluded sites in its prose.
  if (input.allowedDomains.length || input.blockedDomains.length) {
    result.results = result.results.filter((entry) => typeof entry !== "string");
  }
  return result;
}

async function readRestSearch(
  resp: Response,
  input: WebSearchInput,
  ctx: RequestContext,
  apiKey: string,
) {
  let raw: unknown;
  try {
    raw = await resp.json();
  } catch (err) {
    if (ctx.abortSignal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `deepseek web_search returned invalid JSON: ${truncateEllipsis(msg.replaceAll(apiKey, "[redacted]"), 300)}`,
    );
  }

  const hits = parseDeepseekSearchResponse(raw);
  const filtered = dedupeByUrl(filterResults(hits, input.allowedDomains, input.blockedDomains));
  const results: WebSearchPayload["results"] =
    filtered.length > 0
      ? filtered
      : [`No DeepSeek web_search results found for query: ${input.query}`];

  return { results };
}

function parseDeepseekSearchResponse(value: unknown): DeepseekSearchHit[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("deepseek web_search returned malformed response: expected JSON object");
  }
  const root = value as Record<string, unknown>;
  if (!Array.isArray(root.results)) {
    throw new Error("deepseek web_search returned malformed response: missing results array");
  }
  const hits: DeepseekSearchHit[] = [];
  for (const item of root.results) {
    hits.push(parseDeepseekSearchHit(item));
  }
  return hits;
}

function parseDeepseekSearchHit(value: unknown): DeepseekSearchHit {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("deepseek web_search returned malformed result item: expected object");
  }
  const obj = value as Record<string, unknown>;
  const title = typeof obj.title === "string" ? obj.title.trim() : null;
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  if (title === null || !isHttpUrl(url)) {
    throw new Error("deepseek web_search returned malformed result item: invalid title or url");
  }
  const hit: DeepseekSearchHit = { title: title || url, url };
  if (typeof obj.summary === "string" && obj.summary.trim().length > 0) {
    hit.summary = obj.summary.trim();
  }
  if (typeof obj.snippet === "string" && obj.snippet.trim().length > 0) {
    hit.snippet = obj.snippet.trim();
  }
  return hit;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
