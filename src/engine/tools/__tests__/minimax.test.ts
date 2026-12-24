import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { registerProviderConfig } from "@/engine/contract/registry.ts";
import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { config } from "@/engine/providers/minimax/config.ts";
import { API_SEARCH_URL } from "@/engine/providers/minimax/fingerprint.ts";
import { WebSearch } from "@/engine/tools/builtins/web/websearch.ts";
import type { WebSearchInput } from "@/engine/tools/common.ts";
import { searchMinimax } from "@/engine/tools/minimax.ts";
import * as settings from "@/kernel/config/config.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { WEB_SEARCH_MODES } from "@/kernel/std/types/web-search-mode.ts";
import * as credentials from "@/kernel/storage/credentials.ts";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.OTHERSIDE_MINIMAX_API_KEY;
const ctx: RequestContext = {
  provider: "minimax",
  model: "minimax-m3.1-flash",
  effort: "max",
  permissionMode: "default",
  sessionId: "minimax-search-test",
  cwd: "/workspace",
  agentic: true,
};
const input: WebSearchInput = { query: "release notes", allowedDomains: [], blockedDomains: [] };
const result = {
  title: "Release notes",
  link: "https://example.com/releases",
  snippet: "The current release.",
  date: "2026-10-19",
};

interface CapturedRequest {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  signal: AbortSignal | null | undefined;
}

let server: ReturnType<typeof Bun.serve>;
let requests: CapturedRequest[];
let nativeReply: () => Response;
const restores: (() => void)[] = [];

beforeEach(() => {
  process.env.OTHERSIDE_MINIMAX_API_KEY = "minimax-search-fixture-key";
  registerProviderConfig(config);
  const read = spyOn(settings, "loadConfigSync").mockReturnValue({ ...settings.DEFAULT_CONFIG });
  restores.push(() => read.mockRestore());
  requests = [];
  nativeReply = () => Response.json({ organic: [result], base_resp: { status_code: 0 } });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/v1/coding_plan/search") return nativeReply();
      return Response.json({
        Heading: "Fallback result",
        AbstractURL: "https://example.com/fallback",
        RelatedTopics: [],
      });
    },
  });
  globalThis.fetch = Object.assign(
    async (resource: string | URL | Request, init?: RequestInit) => {
      const url = new URL(resource instanceof Request ? resource.url : String(resource));
      requests.push({
        url: url.toString(),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
        signal: init?.signal,
      });
      if (url.toString() !== API_SEARCH_URL && url.hostname !== "api.duckduckgo.com") {
        throw new Error(`Unexpected search request: ${url.origin}${url.pathname}`);
      }
      const local = new URL(url.pathname + url.search, server.url);
      return originalFetch(local, init);
    },
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(() => {
  for (const restore of restores.splice(0)) restore();
  globalThis.fetch = originalFetch;
  server.stop(true);
  if (originalApiKey === undefined) delete process.env.OTHERSIDE_MINIMAX_API_KEY;
  else process.env.OTHERSIDE_MINIMAX_API_KEY = originalApiKey;
});

describe("MiniMax web search", () => {
  it("registers the native search hook", () => {
    expect(config.webSearch).toBe(searchMinimax);
  });

  it.each([
    ...WEB_SEARCH_MODES,
  ])("posts only the query for %s and preserves source metadata", async (mode) => {
    const abort = new AbortController();
    const payload = await searchMinimax({ ...input, mode }, { ...ctx, abortSignal: abort.signal });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://api.minimax.io/v1/coding_plan/search",
      method: "POST",
      body: JSON.stringify({ q: input.query }),
      signal: abort.signal,
    });
    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer minimax-search-fixture-key");
    expect(requests[0]?.headers.get("Content-Type")).toBe("application/json");
    expect(payload).toMatchObject({
      query: input.query,
      provider: "minimax",
      results: [
        { title: result.title, url: result.link, snippet: result.snippet, date: result.date },
      ],
    });
    expect(payload.durationSeconds).toBeGreaterThanOrEqual(0);
  });

  it("filters allowed domains locally without adding request fields", async () => {
    nativeReply = () =>
      Response.json({ organic: [result, { ...result, link: "https://other.test/" }] });
    const payload = await searchMinimax({ ...input, allowedDomains: ["example.com"] }, ctx);
    expect(payload.results).toHaveLength(1);
    expect(requests[0]?.body).toBe(JSON.stringify({ q: input.query }));
  });

  it("filters blocked domains and their subdomains locally", async () => {
    nativeReply = () =>
      Response.json({
        organic: [
          result,
          { ...result, link: "https://sub.example.com/" },
          { title: "Other", link: "https://other.test/" },
        ],
      });
    expect(
      (await searchMinimax({ ...input, blockedDomains: ["example.com"] }, ctx)).results,
    ).toEqual([{ title: "Other", url: "https://other.test/" }]);
  });

  it("deduplicates URLs and returns at most ten sources", async () => {
    nativeReply = () =>
      Response.json({
        organic: [
          result,
          result,
          ...Array.from({ length: 12 }, (_, index) => ({
            title: `Result ${index}`,
            link: `https://example.com/${index}`,
          })),
        ],
      });
    const payload = await searchMinimax(input, ctx);
    expect(payload.results).toHaveLength(10);
    expect(
      payload.results.filter(
        (hit) => typeof hit !== "string" && "url" in hit && hit.url === result.link,
      ),
    ).toHaveLength(1);
  });

  it("rejects malformed hits while accepting optional metadata", async () => {
    nativeReply = () =>
      Response.json({
        organic: [
          null,
          "invalid",
          {},
          { link: "javascript:alert(1)" },
          { link: "not a URL" },
          { link: "https://example.com/", snippet: 7, date: null },
        ],
      });
    expect((await searchMinimax(input, ctx)).results).toEqual([
      { title: "https://example.com/", url: "https://example.com/" },
    ]);
  });

  it.each([
    {},
    { organic: null },
    { organic: [] },
  ])("accepts an empty result response %j", async (body) => {
    nativeReply = () => Response.json(body);
    expect((await searchMinimax(input, ctx)).results).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it.each([
    2057, 2061, 2068,
  ])("falls back once for plan rejection %i returned with HTTP 200", async (code) => {
    nativeReply = () =>
      Response.json({ base_resp: { status_code: code, status_msg: "Plan access required" } });
    const payload = await searchMinimax(input, ctx);
    expect(requests).toHaveLength(2);
    expect(payload.results).toEqual([
      "MiniMax web search is not available to this account; using DuckDuckGo for this search.",
      { title: "Fallback result", url: "https://example.com/fallback" },
    ]);
    expect(payload.provider).toBe("minimax");
    expect(requests[1]?.headers.has("Authorization")).toBe(false);
    expect(new URL(requests[1]!.url).searchParams.get("q")).toBe(input.query);
  });

  it("handles a trailing plan code on the Messages error shape", async () => {
    nativeReply = () =>
      Response.json(
        { error: { type: "invalid_request_error", message: "Not a subscription key (2057)" } },
        { status: 400 },
      );
    expect((await searchMinimax(input, ctx)).results[0]).toContain("using DuckDuckGo");
    expect(requests).toHaveLength(2);
  });

  it("finishes WebSearch successfully when the native endpoint returns HTTP 403", async () => {
    nativeReply = () => Response.json({ error: { message: "API key rejected" } }, { status: 403 });
    const toolResult = await WebSearch.run(
      { id: "search-1", name: "WebSearch", input: { query: input.query } },
      ctx,
    );
    expect(toolResult.is_error).toBeUndefined();
    expect(String(toolResult.content)).toContain("using DuckDuckGo for this search.");
    expect(requests).toHaveLength(2);
  });

  it.each([
    "minimax",
    "openai",
  ] as const)("bounds self-selected fallback after a MiniMax refusal from %s", async (origin) => {
    registerAllProviders();
    spyOn(settings, "loadConfigSync").mockReturnValue({
      ...settings.DEFAULT_CONFIG,
      webSearchFallbackProvider: "minimax",
    });
    const accounts = spyOn(credentials, "loadAll").mockResolvedValue({
      minimax: { apiKey: "fixture" },
    });
    restores.push(() => accounts.mockRestore());
    nativeReply = () => Response.json({ base_resp: { status_code: 2057 } });
    const abort = new AbortController();
    const toolResult = await WebSearch.run(
      {
        id: "search-recursion",
        name: "WebSearch",
        input: { query: input.query, allowed_domains: ["example.com"] },
      },
      { ...ctx, provider: origin, abortSignal: abort.signal },
    );
    expect(toolResult.is_error).toBeUndefined();
    expect(toolResult.content).toContain("using DuckDuckGo for this search.");
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => request.signal)).toEqual([abort.signal, abort.signal]);
    expect(requests.filter((request) => request.url === API_SEARCH_URL)).toHaveLength(1);
  });

  it("does not replace legitimate empty MiniMax results with a configured fallback", async () => {
    spyOn(settings, "loadConfigSync").mockReturnValue({
      ...settings.DEFAULT_CONFIG,
      webSearchFallbackProvider: "antigravity",
    });
    nativeReply = () => Response.json({ organic: [] });
    expect((await searchMinimax(input, ctx)).results).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("keeps fallback decisions local to each call", async () => {
    nativeReply = () => Response.json({ base_resp: { status_code: 2057 } });
    await searchMinimax(input, ctx);
    nativeReply = () => Response.json({ organic: [result] });
    const payload = await searchMinimax(input, ctx);
    expect(requests).toHaveLength(3);
    expect(payload.results).toHaveLength(1);
    expect(payload.results[0]).toMatchObject({ url: result.link });
  });

  it.each([
    [429, 2062, "rate_limited"],
    [529, 2064, "transient"],
    [200, 2056, "usage_limit"],
    [500, 1008, "billing"],
    [400, 2013, "rejected"],
  ] as const)("does not mask HTTP %i code %i failures as entitlement", async (status, code, failure) => {
    nativeReply = () =>
      Response.json({ base_resp: { status_code: code, status_msg: "Search failed" } }, { status });
    try {
      await searchMinimax(input, ctx);
      throw new Error("Expected search rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderHttpError);
      expect(resolveProviderError({ provider: "minimax", error }).failure).toBe(failure);
    }
    expect(requests).toHaveLength(1);
  });

  it.each([
    "not JSON",
    "null",
    '{"organic":{}}',
  ])("rejects a malformed successful response %s", async (body) => {
    nativeReply = () => new Response(body);
    await expect(searchMinimax(input, ctx)).rejects.toThrow("MiniMax web search returned");
    expect(requests).toHaveLength(1);
  });

  it("cancels before making a request without triggering fallback", async () => {
    const abort = new AbortController();
    abort.abort(new Error("Search cancelled"));
    await expect(searchMinimax(input, { ...ctx, abortSignal: abort.signal })).rejects.toThrow(
      "Search cancelled",
    );
    expect(requests).toHaveLength(0);
  });
});
