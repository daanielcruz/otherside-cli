import {
  isRetryableNetworkError,
  resolveProviderError,
} from "@/engine/providers/_shared/provider-error.ts";
import { currentTokens, resolveProjectId } from "@/engine/providers/antigravity/auth.ts";
import { fetchWebSearchModels } from "@/engine/providers/antigravity/catalog.ts";
import { generateContentUrl, TOP_USER_AGENT } from "@/engine/providers/antigravity/fingerprint.ts";
import {
  type CodeAssistCall,
  callCodeAssist,
  replyJson,
} from "@/engine/providers/antigravity/rpc.ts";
import { sleep } from "@/kernel/std/sleep.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  dedupeByUrl,
  filterResults,
  type WebSearchHit,
  type WebSearchInput,
  type WebSearchPayload,
} from "./common.ts";

const DEFAULT_SEARCH_MODEL_ID = "gemini-3.5-flash-lite";
const SEARCH_REQUEST_TYPE = "web_search";
const IMAGE_SEARCH_MAX_RESULTS = 5;
// A grounded search is a read: re-sending it repeats no side effect, so a
// connection dropped mid-request is worth another socket before the tool fails.
const SEARCH_ATTEMPTS = 3;
const SEARCH_RETRY_DELAY_MS = 250;
const SEARCH_MAX_RETRY_DELAY_MS = 2_000;
const SEARCH_SYSTEM_PROMPT =
  "You are a search engine bot. You will be given a query from a user. Your task is to search the web for relevant information that will help the user. You MUST perform a web search. Do not respond or interact with the user, please respond as if they typed the query into a search bar.";

interface GroundedSearch {
  text: string | null;
  sources: WebSearchHit[];
}

interface IndexedSource extends WebSearchHit {
  index: number;
}

interface Citation {
  endIndex: number;
  marker: string;
}

function buildSearchEnvelope(
  input: WebSearchInput,
  selection: { project: string; model: string },
): Record<string, unknown> {
  return {
    project: selection.project,
    request: {
      contents: [{ role: "user", parts: [{ text: input.query }] }],
      systemInstruction: {
        role: "user",
        parts: [{ text: SEARCH_SYSTEM_PROMPT }],
      },
      tools: [
        {
          googleSearch: {
            enhancedContent: { imageSearch: { maxResultCount: IMAGE_SEARCH_MAX_RESULTS } },
            ...(input.allowedDomains.length > 0 ? { includedDomains: input.allowedDomains } : {}),
          },
        },
      ],
      generationConfig: { candidateCount: 1 },
    },
    model: selection.model,
    userAgent: TOP_USER_AGENT,
    requestType: SEARCH_REQUEST_TYPE,
  };
}

export async function searchAntigravity(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  ctx.abortSignal?.throwIfAborted();
  const started = Date.now();
  const tokens = await currentTokens();
  const project = await resolveProjectId(tokens, undefined, ctx.abortSignal);

  const models = await fetchWebSearchModels({
    accessToken: tokens.accessToken,
    project,
    ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
  });
  const payload = await groundedSearchWithFallback(
    {
      url: generateContentUrl(),
      accessToken: tokens.accessToken,
      body: buildSearchEnvelope(input, { project, model: DEFAULT_SEARCH_MODEL_ID }),
      ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    },
    [...new Set([...models, DEFAULT_SEARCH_MODEL_ID])],
  );
  const grounded = parseGrounded(payload, input.blockedDomains);

  return {
    query: input.query,
    provider: ctx.provider,
    results: grounded.text === null ? grounded.sources : [grounded.text, ...grounded.sources],
    durationSeconds: (Date.now() - started) / 1000,
  };
}

async function groundedSearchWithFallback(
  call: CodeAssistCall,
  models: readonly string[],
): Promise<unknown> {
  let modelIndex = 0;
  let attempt = 0;
  while (true) {
    call.signal?.throwIfAborted();
    attempt += 1;
    try {
      const reply = await callCodeAssist({
        ...call,
        body: { ...call.body, model: models[modelIndex] },
      });
      if (!reply.ok) {
        throw new ProviderHttpError({
          provider: "antigravity web_search",
          status: reply.status,
          body: reply.text,
          headers: Object.fromEntries(reply.headers),
        });
      }
      return replyJson(reply);
    } catch (error) {
      if (call.signal?.aborted) throw error;
      if (attempt === SEARCH_ATTEMPTS) {
        if (!isSearchModelUnavailable(error) || modelIndex + 1 >= models.length) throw error;
        modelIndex += 1;
        attempt = 0;
      }
      const delay = searchRetryDelay(error, attempt);
      if (delay === null) throw error;
      if (delay > 0) await sleep(delay, call.signal);
    }
  }
}

function isSearchModelUnavailable(error: unknown): boolean {
  return error instanceof ProviderHttpError && error.status === 503;
}

function searchRetryDelay(error: unknown, attempt: number): number | null {
  let retryAfterMs = 0;
  if (error instanceof ProviderHttpError) {
    if (!isSearchModelUnavailable(error) && error.status !== 429) return null;
    const resolved = resolveProviderError({
      provider: "antigravity",
      error,
      headers: error.headers,
    });
    if (!resolved.retryable) return null;
    retryAfterMs = resolved.retryAfterMs ?? 0;
  } else if (!isRetryableNetworkError(error)) {
    return null;
  }
  const delay = Math.max(SEARCH_RETRY_DELAY_MS * attempt, retryAfterMs);
  // A long server delay ends the search instead of retrying before it is allowed.
  return delay <= SEARCH_MAX_RETRY_DELAY_MS ? delay : null;
}

function parseGrounded(payload: unknown, blockedDomains: readonly string[]): GroundedSearch {
  const root = isRecord(payload) ? payload : null;
  const response = root && isRecord(root.response) ? root.response : root;
  const candidates = response && Array.isArray(response.candidates) ? response.candidates : [];
  const candidate = isRecord(candidates[0]) ? candidates[0] : null;
  if (!candidate) throw new Error("Gemini search returned no candidates");
  const content = isRecord(candidate.content) ? candidate.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  if (parts.length === 0) throw new Error("Gemini search returned no parts");
  const answer = answerParts(parts);
  const grounding = isRecord(candidate.groundingMetadata) ? candidate.groundingMetadata : null;
  const sources = groundingSources(grounding?.groundingChunks, blockedDomains);
  const hits = dedupeByUrl(sources.map(({ title, url }) => ({ title, url })));
  // A grounded reply can end with no answer text at all; that is an empty search, not a failure.
  if (answer.text.trim().length === 0) return { text: null, sources: hits };
  const citations = groundingCitations(grounding?.groundingSupports, sources, answer.byteOffsets);
  const summary = insertCitations(answer.text, citations);
  const links = sources.map((source) => `[${source.index + 1}] [${source.title}](${source.url})`);
  return {
    text: links.length > 0 ? `${summary}\n\nSources:\n${links.join("\n")}` : summary,
    sources: hits,
  };
}

/** The reply's answer text, without thought parts, and where each part starts in its UTF-8 bytes. */
function answerParts(parts: unknown[]): { text: string; byteOffsets: Map<number, number> } {
  let text = "";
  let bytes = 0;
  const byteOffsets = new Map<number, number>();
  for (const [index, part] of parts.entries()) {
    if (!isRecord(part) || typeof part.text !== "string" || part.thought === true) continue;
    byteOffsets.set(index, bytes);
    text += part.text;
    bytes += Buffer.byteLength(part.text, "utf8");
  }
  return { text, byteOffsets };
}

function groundingSources(chunks: unknown, blockedDomains: readonly string[]): IndexedSource[] {
  if (!Array.isArray(chunks)) return [];
  const sources: IndexedSource[] = [];
  for (const [index, chunk] of chunks.entries()) {
    if (!isRecord(chunk) || !isRecord(chunk.web)) continue;
    const { uri, title } = chunk.web;
    sources.push({
      index,
      title: typeof title === "string" && title.length > 0 ? title : "Untitled",
      url: typeof uri === "string" && uri.length > 0 ? uri : "No URI",
    });
  }
  return blockedDomains.length > 0 ? filterResults(sources, [], blockedDomains) : sources;
}

function groundingCitations(
  supports: unknown,
  sources: IndexedSource[],
  partOffsets: ReadonlyMap<number, number>,
): Citation[] {
  if (!Array.isArray(supports)) return [];
  const sourceIndices = new Set(sources.map((source) => source.index));
  const citations: Citation[] = [];
  for (const support of supports) {
    if (!isRecord(support) || !isRecord(support.segment)) continue;
    const partEnd = support.segment.endIndex ?? 0;
    const partOffset = partOffsets.get(Number(support.segment.partIndex ?? 0));
    const indices = support.groundingChunkIndices;
    if (
      typeof partEnd !== "number" ||
      !Number.isInteger(partEnd) ||
      partEnd < 0 ||
      partOffset === undefined ||
      !Array.isArray(indices)
    ) {
      continue;
    }
    const endIndex = partOffset + partEnd;
    const marker = indices
      .filter((index): index is number => typeof index === "number" && sourceIndices.has(index))
      .map((index) => `[${index + 1}]`)
      .join("");
    if (marker) citations.push({ endIndex, marker });
  }
  return citations.sort((left, right) => right.endIndex - left.endIndex);
}

function insertCitations(text: string, citations: Citation[]): string {
  // Grounding offsets count UTF-8 bytes, not JavaScript string characters.
  const bytes = Buffer.from(text, "utf8");
  let cited = bytes;
  for (const { endIndex, marker } of citations) {
    if (endIndex < 0 || endIndex > bytes.length) continue;
    const nextByte = bytes[endIndex];
    if (nextByte !== undefined && (nextByte & 0xc0) === 0x80) continue;
    cited = Buffer.concat([
      cited.subarray(0, endIndex),
      Buffer.from(marker),
      cited.subarray(endIndex),
    ]);
  }
  return cited.toString("utf8");
}
