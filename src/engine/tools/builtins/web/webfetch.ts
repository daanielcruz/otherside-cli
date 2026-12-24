import { STATUS_CODES } from "node:http";
import { findModel } from "@/engine/model/catalog.ts";
import { INLINE_OUTPUT_CHARACTER_LIMIT } from "@/engine/tool-output-archive/index.ts";
import { htmlToMarkdown } from "@/engine/tools/builtins/web/html-markdown.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { WebFetchSchema } from "@/engine/tools/dynamic/WebFetch.ts";
import { isAbortError } from "@/kernel/std/stream/abort.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 10;
const MAX_URL_LENGTH = 2000;
/** Share of the model's context window one page may fill inline. */
const INLINE_CONTEXT_SHARE = 0.03;
const CHARACTERS_PER_TOKEN = 4;
const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX_ENTRIES = 128;
const CACHE_MAX_BYTES = 50 * 1024 * 1024;
/** Doc sites that serve markdown directly skip the HTML conversion. */
const ACCEPT_HEADER =
  "text/markdown,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

const REJECTED_CONTENT_TYPE_SUBSTRINGS = [
  "application/octet-stream",
  "application/pdf",
  "image/",
  "audio/",
  "video/",
  "application/zip",
  "application/x-tar",
  "application/x-gzip",
  "application/x-7z-compressed",
];

interface WebFetchInput {
  url?: unknown;
  offset?: unknown;
}

interface CachedPage {
  text: string;
  meta: NonNullable<ToolResult["meta"]>;
  storedAt: number;
  sizeBytes: number;
}

/** Pages fetched in this process, so a repeat fetch within the TTL skips the network. */
const pageCache = new Map<string, CachedPage>();
let pageCacheBytes = 0;

/** HTTP/2 carries no reason phrase, so the code's standard text stands in for it. */
function statusText(resp: Response): string {
  return resp.statusText || STATUS_CODES[resp.status] || "";
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

function isHtmlContentType(ct: string): boolean {
  const lower = ct.toLowerCase();
  return lower.includes("text/html") || lower.includes("application/xhtml");
}

function isRejectedContentType(ct: string): boolean {
  const lower = ct.toLowerCase();
  return REJECTED_CONTENT_TYPE_SUBSTRINGS.some((needle) => lower.includes(needle));
}

/** An inline image's base64 payload is noise to a model; its media type is kept. */
export function stripBase64DataUris(text: string): string {
  return text.replace(
    /(?<![A-Za-z0-9])data:([^;,\s]{1,80});base64,[A-Za-z0-9+/=]{4,}/g,
    (_m, mime: string) => `[base64 ${mime} data removed]`,
  );
}

/** How much of a page goes inline: a share of the model's window, under the archive limit. */
export function inlineCharacterBudget(ctx: Pick<RequestContext, "provider" | "model">): number {
  const window = findModel({ provider: ctx.provider, model: ctx.model })?.contextWindow;
  if (window === undefined) return INLINE_OUTPUT_CHARACTER_LIMIT;
  const share = Math.floor(window * CHARACTERS_PER_TOKEN * INLINE_CONTEXT_SHARE);
  return Math.min(share, INLINE_OUTPUT_CHARACTER_LIMIT);
}

function pagingFooter(start: number, end: number, total: number): string {
  return `\n\n[WebFetch note: this page's text is ${total} characters long and the answer above covers only characters ${start} to ${end}; the final ${total - end} were not read — to read on, call WebFetch again with the same url and offset: ${end}.]`;
}

/** Character offsets address the converted page, not the HTML or a previous result's footer. */
function boundedContent(text: string, budget: number, offset: number): string {
  // An arbitrary offset may land on the second code unit of a pair.
  const code = text.charCodeAt(offset);
  const start = code >= 0xdc00 && code <= 0xdfff ? offset + 1 : offset;
  if (offset > 0 && start >= text.length) {
    return `Nothing left to read from offset ${offset}: this page's text is ${text.length} characters long.`;
  }
  if (text.length - start <= budget) return text.slice(start);
  const footerRoom = pagingFooter(start, start + budget, text.length).length;
  let end = start + Math.max(0, budget - footerRoom);
  while (end - start + pagingFooter(start, end, text.length).length > budget) end--;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(start, end) + pagingFooter(start, end, text.length);
}

function removeCachedPage(url: string): void {
  const entry = pageCache.get(url);
  if (!entry) return;
  pageCache.delete(url);
  pageCacheBytes -= entry.sizeBytes;
}

function cachedPage(url: string): CachedPage | undefined {
  const entry = pageCache.get(url);
  if (!entry) return undefined;
  if (Date.now() - entry.storedAt >= CACHE_TTL_MS) {
    removeCachedPage(url);
    return undefined;
  }
  // Reading a page makes it most recently used without extending its lifetime.
  pageCache.delete(url);
  pageCache.set(url, entry);
  return entry;
}

function cachePage(url: string, page: CachedPage): void {
  if (page.sizeBytes > CACHE_MAX_BYTES) return;
  removeCachedPage(url);
  const now = Date.now();
  for (const [key, entry] of pageCache) {
    if (now - entry.storedAt >= CACHE_TTL_MS) removeCachedPage(key);
  }
  while (pageCache.size >= CACHE_MAX_ENTRIES || pageCacheBytes + page.sizeBytes > CACHE_MAX_BYTES) {
    const oldest = pageCache.keys().next().value;
    if (oldest === undefined) break;
    removeCachedPage(oldest);
  }
  pageCache.set(url, page);
  pageCacheBytes += page.sizeBytes;
}

export function clearWebFetchCache(): void {
  pageCache.clear();
  pageCacheBytes = 0;
}

/** Reads at most `limit` bytes of a body, and says whether anything was left unread. */
export async function readCappedBody(
  resp: Response,
  limit = MAX_BODY_BYTES,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!resp.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength === 0) continue;
    const room = limit - size;
    // A body that fills the cap exactly is whole only if nothing follows it, so the
    // read goes on until a further byte or the end says which.
    if (room === 0 || value.byteLength > room) {
      if (room > 0) chunks.push(value.subarray(0, room));
      size += room;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

/**
 * Models often add a `prompt` saying what to look for in the page. WebFetch returns
 * the page itself, so that question has nothing to run on: it is dropped and the
 * call fetches as usual instead of failing for an undeclared field.
 */
function withoutPageQuestion(input: unknown): unknown {
  if (!isRecord(input) || !("prompt" in input)) return input;
  const { prompt: _question, ...rest } = input;
  return rest;
}

export const WebFetch: ToolHandler = {
  schema: {
    name: WebFetchSchema.name,
    description: WebFetchSchema.description,
    inputSchema: WebFetchSchema.inputSchema,
  },
  isConcurrencySafe: true,
  coerceInput: withoutPageQuestion,
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as WebFetchInput;
    const url = typeof args.url === "string" ? args.url : null;
    if (!url) return err(call.id, "url is required");
    const offset = args.offset === undefined ? 0 : args.offset;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      return err(call.id, "offset must be a non-negative safe integer");
    }
    if (url.length > MAX_URL_LENGTH) {
      return err(call.id, `url is longer than ${MAX_URL_LENGTH} characters`);
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (e) {
      return err(call.id, `invalid url \`${url}\`: ${(e as Error).message}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return err(
        call.id,
        `unsupported url scheme \`${parsed.protocol.replace(":", "")}\` (only http / https)`,
      );
    }
    if (parsed.username || parsed.password) {
      return err(call.id, "url must not carry credentials");
    }
    if (parsed.protocol === "http:") parsed.protocol = "https:";
    const requested = parsed.toString();

    const cached = cachedPage(requested);
    if (cached) {
      return {
        tool_use_id: call.id,
        content: boundedContent(cached.text, inlineCharacterBudget(ctx), offset),
        meta: cached.meta,
      };
    }

    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    // A cancelled turn stops the fetch as well as the deadline does.
    const signal = ctx.abortSignal ? AbortSignal.any([deadline, ctx.abortSignal]) : deadline;
    try {
      let current = requested;
      let resp: Response | null = null;
      let redirects = 0;
      while (true) {
        resp = await fetch(current, {
          signal,
          redirect: "manual",
          headers: { Accept: ACCEPT_HEADER },
        });
        if (resp.status >= 300 && resp.status < 400 && resp.headers.has("location")) {
          const next = new URL(resp.headers.get("location") ?? "", current).toString();
          const fromHost = new URL(current).host;
          const toHost = new URL(next).host;
          if (fromHost !== toHost) {
            return {
              tool_use_id: call.id,
              content: `Cross-host redirect from ${fromHost} to ${next}. Make a new WebFetch call with the redirect URL if needed.`,
              meta: { kind: "fetch", code: resp.status, codeText: statusText(resp), bytes: 0 },
            };
          }
          redirects++;
          if (redirects > MAX_REDIRECTS)
            return err(call.id, `too many redirects (>${MAX_REDIRECTS})`);
          current = next;
          continue;
        }
        break;
      }
      if (!resp) return err(call.id, "fetch produced no response");

      const finalUrl = current;
      const contentType = resp.headers.get("content-type") ?? "application/octet-stream";

      if (!resp.ok) {
        const hint = httpErrorHint(resp.status);
        return {
          tool_use_id: call.id,
          content: hint
            ? `Request to ${finalUrl} failed with HTTP ${resp.status}. ${hint}`
            : `Request to ${finalUrl} failed with HTTP ${resp.status}.`,
          is_error: true,
        };
      }
      if (isRejectedContentType(contentType)) {
        return err(
          call.id,
          `refused binary content type \`${contentType}\` for url \`${finalUrl}\``,
        );
      }

      const body = await readCappedBody(resp);
      if (body.truncated)
        return err(call.id, `maxContentLength size of ${MAX_BODY_BYTES} exceeded`);
      const text = new TextDecoder("utf-8", { fatal: false }).decode(body.bytes);
      const page = stripBase64DataUris(
        isHtmlContentType(contentType) ? await htmlToMarkdown(text) : text,
      );
      const cached: CachedPage = {
        text: page,
        meta: {
          kind: "fetch",
          code: resp.status,
          codeText: statusText(resp),
          bytes: body.bytes.byteLength,
        },
        storedAt: Date.now(),
        sizeBytes: Buffer.byteLength(page, "utf8"),
      };
      cachePage(requested, cached);
      return {
        tool_use_id: call.id,
        content: boundedContent(cached.text, inlineCharacterBudget(ctx), offset),
        meta: cached.meta,
      };
    } catch (e) {
      if (ctx.abortSignal?.aborted) return err(call.id, "fetch cancelled");
      const msg =
        isAbortError(e) || deadline.aborted
          ? `fetch timed out after ${REQUEST_TIMEOUT_MS}ms`
          : `fetch failed: ${(e as Error).message}`;
      return err(call.id, msg);
    }
  },
};

function httpErrorHint(status: number): string {
  if (status === 401)
    return "401 Unauthorized — credentials missing or invalid. Check API key/token.";
  if (status === 403)
    return "403 Forbidden — request rejected. May need authentication or different headers.";
  if (status === 404) return "404 Not Found — the resource does not exist at this URL.";
  if (status === 429) return "429 Too Many Requests — rate-limited. Back off and retry later.";
  if (status >= 500 && status < 600)
    return `${status} Server Error — the remote server failed. Retry later.`;
  if (status >= 400 && status < 500) return `${status} Client Error.`;
  return "";
}
