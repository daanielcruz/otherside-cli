import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as auth from "@/engine/providers/kimi/auth.ts";
import { WebSearch } from "@/engine/tools/builtins/web/websearch.ts";
import { searchKimi } from "@/engine/tools/kimi.ts";
import { searchToolResult } from "@/engine/tools/websearch/common.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { WEB_SEARCH_MODES } from "@/kernel/std/types/web-search-mode.ts";

const FIXTURE_KEY = "fixture-kimi-key-not-real";
const ctx: RequestContext = {
  provider: "kimi",
  model: "k3",
  effort: "high",
  sessionId: "fixture-session",
  permissionMode: "default",
  cwd: "/workspace/fixture",
};
const input = {
  query: "structured search",
  allowedDomains: [],
  blockedDomains: [],
  toolUseId: "call_search_1",
};
const hit = {
  site_name: "Example",
  title: "A page",
  url: "https://example.com/page",
  snippet: "A useful snippet",
  date: "2026-10-20",
};
const restores: (() => void)[] = [];

beforeAll(registerAllProviders);
beforeEach(() => {
  const authSpy = spyOn(auth, "requestSigning").mockResolvedValue({
    signIn: { kind: "standard" },
    apiKey: FIXTURE_KEY,
    connection: {},
  });
  restores.push(() => authSpy.mockRestore());
});
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

function response(value: unknown): void {
  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json(value), { preconnect: globalThis.fetch.preconnect }),
  );
  restores.push(() => fetch.mockRestore());
}

describe("Kimi web search", () => {
  it("uses the direct search service registered for the provider", () => {
    expect(getProviderConfig("kimi")?.webSearch).toBe(searchKimi);
  });

  it.each(
    [...WEB_SEARCH_MODES, undefined].map((mode) => ({ mode, label: mode ?? "omitted" })),
  )("sends one $label search request with the expected crawling setting", async ({ mode }) => {
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ search_results: [hit] }),
    );
    restores.push(() => fetch.mockRestore());
    const result = await searchKimi({ ...input, ...(mode ? { mode } : {}) }, ctx);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.kimi.com/coding/v1/search");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      text_query: input.query,
      limit: 5,
      enable_page_crawling: mode === "extended",
      timeout_seconds: 30,
    });
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${FIXTURE_KEY}`);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("User-Agent")).toMatch(/^claude-cli\/[^ ]+ \(external, sdk-cli\)$/);
    expect(headers.get("x-app")).toBe("cli");
    expect(headers.get("x-claude-code-session-id")).toBe(ctx.sessionId);
    expect(headers.get("x-client-request-id")).toMatch(/^[\da-f-]{36}$/);
    expect(headers.get("x-msh-tool-call-id")).toBe(input.toolUseId);
    expect(result).toMatchObject({
      searchCount: 1,
      sources: [{ title: hit.title, url: hit.url, snippet: hit.snippet, date: hit.date }],
    });
    expect(searchToolResult(result, "call_1").content).toContain(
      `Title: ${hit.title}\nDate: ${hit.date}\nURL: ${hit.url}\nSummary: ${hit.snippet}`,
    );
  });

  it("maps empty results without another model call or fallback", async () => {
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ search_results: [] }),
    );
    restores.push(() => fetch.mockRestore());
    const result = await searchKimi(input, ctx);
    expect(result).toMatchObject({ results: [{ content: [] }], sources: [], searchCount: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("filters allowed and blocked domains and deduplicates complete sources", async () => {
    response({
      search_results: [
        hit,
        { ...hit, title: "Duplicate" },
        { ...hit, title: "Other", url: "https://other.test/page" },
        { ...hit, title: "Docs", url: "https://docs.example.com/page" },
      ],
    });
    const allowed = await searchKimi({ ...input, allowedDomains: ["example.com"] }, ctx);
    const blocked = await searchKimi({ ...input, blockedDomains: ["other.test"] }, ctx);
    expect(allowed.sources).toHaveLength(2);
    expect(blocked.sources).toEqual(allowed.sources);
    expect(allowed.sources?.map((source) => source.title)).toEqual(["A page", "Docs"]);
  });

  for (const value of [
    null,
    {},
    { search_results: null },
    { search_results: [null] },
    { search_results: [{ title: "Missing fields" }] },
    { search_results: [{ ...hit, url: "javascript:alert(1)" }] },
    { search_results: [{ ...hit, date: 42 }] },
  ]) {
    it(`rejects malformed response ${JSON.stringify(value)}`, async () => {
      response(value);
      await expect(searchKimi(input, ctx)).rejects.toThrow(/malformed/);
    });
  }

  it("rejects non-JSON success bodies", async () => {
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response("not JSON"));
    restores.push(() => fetch.mockRestore());
    await expect(searchKimi(input, ctx)).rejects.toThrow("invalid JSON");
  });

  const failures = [
    {
      status: 403,
      body: {
        error: {
          type: "access_terminated_error",
          message: "You've reached your weekly usage limit",
        },
      },
      failure: "usage_limit",
    },
    {
      status: 429,
      body: { error: { message: "You exceeded your current token quota. Please recharge" } },
      failure: "billing",
    },
    { status: 402, body: { error: { message: "Membership is inactive" } }, failure: "billing" },
    {
      status: 403,
      body: { error: { message: "Only available for Coding Agents" } },
      failure: "auth",
    },
    { status: 403, body: { error: { message: "Concurrent request limit" } }, failure: "auth" },
    {
      status: 401,
      body: { error: { message: "Subscription does not have access to this model" } },
      failure: "model_unavailable",
    },
    {
      status: 429,
      body: { error: { type: "rate_limit_error", message: "Rate limit" } },
      failure: "rate_limited",
    },
    { status: 503, body: { error: { message: "Service unavailable" } }, failure: "transient" },
  ] as const;
  for (const fixture of failures) {
    it(`classifies HTTP ${fixture.status} as ${fixture.failure} without retrying`, async () => {
      const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
        Response.json(fixture.body, { status: fixture.status, headers: { "Retry-After": "2" } }),
      );
      restores.push(() => fetch.mockRestore());
      let caught: unknown;
      try {
        await searchKimi(input, ctx);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderHttpError);
      expect(resolveProviderError({ provider: "kimi", error: caught })).toMatchObject({
        status: fixture.status,
        failure: fixture.failure,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }

  it("redacts an echoed credential before returning a bounded error", async () => {
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(`Rejected ${FIXTURE_KEY}: ${"x".repeat(1000)}`, { status: 403 }),
    );
    restores.push(() => fetch.mockRestore());
    const result = await WebSearch.run(
      { id: "call_1", name: "WebSearch", input: { query: input.query } },
      ctx,
    );
    expect(result.is_error).toBe(true);
    expect(result.content).not.toContain(FIXTURE_KEY);
    expect(String(result.content).length).toBeLessThan(500);
  });

  it("propagates abortSignal and does not swallow cancellation during body reads", async () => {
    const abort = new AbortController();
    const cancellation = new DOMException("Cancelled fixture", "AbortError");
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_url: string | URL | Request, init?: RequestInit) => {
          expect(init?.signal).toBe(abort.signal);
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  abort.abort(cancellation);
                  controller.error(cancellation);
                },
              },
              { highWaterMark: 0 },
            ),
          );
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    restores.push(() => fetch.mockRestore());
    await expect(searchKimi(input, { ...ctx, abortSignal: abort.signal })).rejects.toBe(
      cancellation,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never sends a request after cancellation", async () => {
    const abort = new AbortController();
    abort.abort();
    const fetch = spyOn(globalThis, "fetch");
    restores.push(() => fetch.mockRestore());
    await expect(searchKimi(input, { ...ctx, abortSignal: abort.signal })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses a local search endpoint override and the WebSearch result path", async () => {
    const directory = mkdtempSync(join(process.env.TMPDIR || process.cwd(), "kimi-search-"));
    const priorConfig = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        expect(new URL(request.url).pathname).toBe("/coding/v1/search");
        expect(await request.json()).toEqual({
          text_query: input.query,
          limit: 5,
          enable_page_crawling: false,
          timeout_seconds: 30,
        });
        expect(request.headers.get("x-msh-tool-call-id")).toBe("call_e2e");
        return Response.json({ search_results: [hit] });
      },
    });
    try {
      const path = join(directory, "devtools.json");
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          environment: {},
          providers: { kimi: { search: `http://127.0.0.1:${server.port}/coding/v1/search` } },
        }),
      );
      process.env.OTHERSIDE_DEVTOOLS_CONFIG = path;
      resetDevtoolsForTest();
      const result = await WebSearch.run(
        { id: "call_e2e", name: "WebSearch", input: { query: input.query } },
        ctx,
      );
      expect(result.is_error).toBeUndefined();
      expect(result.meta).toMatchObject({
        kind: "web_search",
        searchCount: 1,
        sources: [{ title: hit.title, url: hit.url, snippet: hit.snippet, date: hit.date }],
      });
      expect(result.content).toContain(`Links: [{"title":"${hit.title}","url":"${hit.url}"}]`);
      expect(result.content).toContain("REMINDER: You MUST include the sources above");
    } finally {
      server.stop(true);
      if (priorConfig === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
      else process.env.OTHERSIDE_DEVTOOLS_CONFIG = priorConfig;
      resetDevtoolsForTest();
      removeScratch(directory);
    }
  });
});
