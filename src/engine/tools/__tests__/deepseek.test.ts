import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { MODELS } from "@/engine/providers/deepseek/config.ts";
import { translateRequestDeepseek } from "@/engine/providers/deepseek/translate.ts";
import { WebSearch } from "@/engine/tools/builtins/web/websearch.ts";
import { filterResults } from "@/engine/tools/common.ts";
import { searchDeepseek } from "@/engine/tools/deepseek.ts";
import { searchDuckDuckGo } from "@/engine/tools/duckduckgo.ts";
import * as settings from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { WEB_SEARCH_MODES } from "@/kernel/std/types/web-search-mode.ts";

registerAllProviders();

const tempDir = join(tmpdir(), `.deepseek-websearch-test-${process.pid}`);
const priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
const priorCanonicalKey = process.env.OTHERSIDE_DEEPSEEK_API_KEY;
const priorVendorKey = process.env.DEEPSEEK_API_KEY;
const priorDevtools = process.env.OTHERSIDE_DEVTOOLS_CONFIG;

const FIXTURE_KEY = "sk-deepseek-fixture-only-not-real";

function makeContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "deepseek",
    model: "deepseek-flash",
    sessionId: "deepseek-websearch-test",
    cwd: tempDir,
    permissionMode: "default",
    effort: "high",
    ...overrides,
  };
}

const restContext = makeContext({ model: "deepseek-unknown" });

beforeAll(() => {
  mkdirSync(tempDir, { recursive: true });
  writeFileSync(
    join(tempDir, "credentials.json"),
    JSON.stringify({ deepseek: { apiKey: FIXTURE_KEY } }),
  );
  process.env.OTHERSIDE_CONFIG_DIR = tempDir;
  delete process.env.OTHERSIDE_DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  resetDevtoolsForTest();
});

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
  if (priorCanonicalKey === undefined) delete process.env.OTHERSIDE_DEEPSEEK_API_KEY;
  else process.env.OTHERSIDE_DEEPSEEK_API_KEY = priorCanonicalKey;
  if (priorVendorKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = priorVendorKey;
  if (priorDevtools === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  else process.env.OTHERSIDE_DEVTOOLS_CONFIG = priorDevtools;
  resetDevtoolsForTest();
  removeScratch(tempDir);
});

describe("deepseek websearch", () => {
  it("wires searchDeepseek on the deepseek provider instead of the DuckDuckGo fallback", () => {
    const cfg = getProviderConfig("deepseek");
    expect(cfg).toBeDefined();
    expect(cfg?.webSearch).toBe(searchDeepseek);
    expect(cfg?.webSearch).not.toBe(searchDuckDuckGo);
  });

  it.each([
    ...WEB_SEARCH_MODES,
  ])("sends only the query for %s and honors endpoint overrides", async (mode) => {
    const originalFetch = globalThis.fetch;
    const devtoolsPath = join(tempDir, "devtools.json");
    writeFileSync(
      devtoolsPath,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: {
          deepseek: {
            search: "http://127.0.0.1:18080/v1/tools/search",
          },
        },
      }),
    );
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = devtoolsPath;
    resetDevtoolsForTest();

    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          results: [
            {
              rerank_score: 2.7,
              title: "DeepSeek Search Guide",
              url: "https://api-docs.deepseek.com/guides/search",
              snippet: "Short UI snippet",
              summary: "Detailed summary for model consumption.",
              content: "",
              site_name: "DeepSeek Docs",
              site_icon: "https://api-docs.deepseek.com/favicon.ico",
              date: "2026-10-17T00:00:00+00:00",
              authority: 4,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    try {
      const query =
        'DeepSeek "exact phrase" site:github.com OR site:deepseek.com -ads lang:zh,en after:2025';
      const payload = await searchDeepseek(
        { query, mode, allowedDomains: [], blockedDomains: [] },
        restContext,
      );

      expect(capturedUrl).toBe("http://127.0.0.1:18080/v1/tools/search");
      expect(capturedInit?.method).toBe("POST");
      const headers = capturedInit?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
      expect(headers.Authorization).toBe(`Bearer ${FIXTURE_KEY}`);
      const parsedBody = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
      expect(parsedBody).toEqual({ query });
      expect(parsedBody.model).toBeUndefined();
      expect(parsedBody.messages).toBeUndefined();

      expect(payload.query).toBe(query);
      expect(payload.provider).toBe("deepseek");
      expect(payload.results).toEqual([
        {
          title: "DeepSeek Search Guide",
          url: "https://api-docs.deepseek.com/guides/search",
          summary: "Detailed summary for model consumption.",
          snippet: "Short UI snippet",
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
      resetDevtoolsForTest();
    }
  });

  it("omits invalid or empty optional summary/snippet fields and drops unused metadata", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              title: "Only Title And URL",
              url: "https://example.com/a",
              snippet: "   ",
              summary: null,
              rerank_score: 1.9,
              authority: 2,
              site_icon: "https://example.com/icon.png",
            },
            {
              title: "With Snippet Only",
              url: "http://example.com/b",
              snippet: "Valid snippet",
              summary: 123,
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    try {
      const payload = await searchDeepseek(
        { query: "test optional fields", allowedDomains: [], blockedDomains: [] },
        restContext,
      );
      expect(payload.results).toEqual([
        { title: "Only Title And URL", url: "https://example.com/a" },
        { title: "With Snippet Only", url: "http://example.com/b", snippet: "Valid snippet" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses a result URL when its title is an empty string", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        results: [{ title: "", url: "https://example.com/search", summary: "A useful summary" }],
      })) as unknown as typeof fetch;
    try {
      const payload = await searchDeepseek(
        { query: "empty title", allowedDomains: [], blockedDomains: [] },
        restContext,
      );
      expect(payload.results).toEqual([
        {
          title: "https://example.com/search",
          url: "https://example.com/search",
          summary: "A useful summary",
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("filters allowed/blocked domains (including subdomains), deduplicates by URL, and preserves order", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            { title: "Blocked Host", url: "https://sub.blocked.org/page" },
            { title: "First Docs", url: "https://docs.example.com/guide", summary: "First" },
            {
              title: "Duplicate First Docs",
              url: "https://docs.example.com/guide",
              summary: "Dup",
            },
            { title: "Root Example", url: "https://example.com/root", snippet: "Second" },
            { title: "Other Host", url: "https://other.net/item" },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    try {
      const allowedPayload = await searchDeepseek(
        { query: "domain filter", allowedDomains: ["example.com"], blockedDomains: [] },
        restContext,
      );
      expect(allowedPayload.results).toEqual([
        { title: "First Docs", url: "https://docs.example.com/guide", summary: "First" },
        { title: "Root Example", url: "https://example.com/root", snippet: "Second" },
      ]);

      const blockedPayload = await searchDeepseek(
        {
          query: "domain filter",
          allowedDomains: [],
          blockedDomains: ["blocked.org", "other.net"],
        },
        restContext,
      );
      expect(blockedPayload.results).toEqual([
        { title: "First Docs", url: "https://docs.example.com/guide", summary: "First" },
        { title: "Root Example", url: "https://example.com/root", snippet: "Second" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("accepts 128 Unicode code points (including astral characters) and rejects 129 without calling fetch", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    let sentQuery = "";
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      fetchCalls += 1;
      sentQuery = (JSON.parse(String(init?.body)) as { query: string }).query;
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const query128 = "\u{10400}".repeat(128);
      expect(Array.from(query128).length).toBe(128);
      expect(query128.length).toBe(256);

      await searchDeepseek(
        { query: query128, allowedDomains: [], blockedDomains: [] },
        restContext,
      );
      expect(fetchCalls).toBe(1);
      expect(sentQuery).toBe(query128);

      const query129 = `${query128}a`;
      expect(Array.from(query129).length).toBe(129);
      await expect(
        searchDeepseek({ query: query129, allowedDomains: [], blockedDomains: [] }, restContext),
      ).rejects.toThrow(/exceeds 128 characters \(129\)/);
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns legitimate empty search message on results: [] without external fallback", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const payload = await searchDeepseek(
        { query: "obscure query", allowedDomains: [], blockedDomains: [] },
        restContext,
      );
      expect(urls).toEqual(["https://api.deepseek.com/v1/tools/search"]);
      expect(payload).toEqual({
        query: "obscure query",
        provider: "deepseek",
        results: ["No DeepSeek web_search results found for query: obscure query"],
        durationSeconds: expect.any(Number),
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("throws on malformed JSON or invalid schema instead of faking an empty result", async () => {
    const originalFetch = globalThis.fetch;
    const badPayloads = [
      "{not-json",
      JSON.stringify(null),
      JSON.stringify([]),
      JSON.stringify({}),
      JSON.stringify({ results: "not-an-array" }),
      JSON.stringify({ results: [null] }),
      JSON.stringify({ results: [{ title: 42, url: "https://example.com" }] }),
      JSON.stringify({ results: [{ title: "Missing URL" }] }),
      JSON.stringify({ results: [{ title: "Bad scheme", url: "javascript:alert(1)" }] }),
      JSON.stringify({ results: [{ title: "Invalid URL", url: "not a url" }] }),
    ];

    try {
      for (const body of badPayloads) {
        globalThis.fetch = (async () =>
          new Response(body, { status: 200 })) as unknown as typeof fetch;
        await expect(
          searchDeepseek(
            { query: "schema test", allowedDomains: [], blockedDomains: [] },
            restContext,
          ),
        ).rejects.toThrow(/deepseek web_search returned (invalid JSON|malformed)/);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("surfaces bounded HTTP 401/402/429/5xx errors without leaking the API key", async () => {
    const originalFetch = globalThis.fetch;
    const statuses = [
      { status: 401, body: '{"error":{"message":"Authentication Fails"}}' },
      { status: 402, body: '{"error":{"message":"Insufficient Balance"}}' },
      { status: 429, body: '{"error":{"message":"Rate limit reached"}}' },
      { status: 503, body: '{"error":{"message":"Downstream timeout"}}' },
      { status: 500, body: `Rejected credential ${FIXTURE_KEY}: ${"x".repeat(1000)}` },
    ];

    try {
      for (const { status, body } of statuses) {
        globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
        let caught: Error | undefined;
        try {
          await searchDeepseek(
            { query: "error test", allowedDomains: [], blockedDomains: [] },
            restContext,
          );
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).toBeDefined();
        expect(caught?.message).toContain(`HTTP ${status}`);
        expect(caught?.message).not.toContain(FIXTURE_KEY);
        expect(caught?.message.length).toBeLessThan(600);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("propagates abortSignal and network failures", async () => {
    const originalFetch = globalThis.fetch;
    const abort = new AbortController();
    let receivedSignal: AbortSignal | null | undefined;

    try {
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        receivedSignal = init?.signal;
        throw new Error("socket hang up");
      }) as unknown as typeof fetch;

      await expect(
        searchDeepseek(
          { query: "network fail", allowedDomains: [], blockedDomains: [] },
          makeContext({ abortSignal: abort.signal }),
        ),
      ).rejects.toThrow("socket hang up");
      expect(receivedSignal).toBe(abort.signal);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves cancellation while reading the response body", async () => {
    const originalFetch = globalThis.fetch;
    const abort = new AbortController();
    const cancellation = new DOMException("Fixture cancelled", "AbortError");
    globalThis.fetch = (async () => {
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
    }) as unknown as typeof fetch;
    try {
      await expect(
        searchDeepseek(
          { query: "cancel during response", allowedDomains: [], blockedDomains: [] },
          makeContext({ abortSignal: abort.signal }),
        ),
      ).rejects.toBe(cancellation);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps REST when a different provider selects DeepSeek as its fallback", async () => {
    const config = spyOn(settings, "loadConfigSync").mockReturnValue({
      ...settings.DEFAULT_CONFIG,
      webSearchFallbackProvider: "deepseek",
    });
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        results: [
          {
            title: "DeepSeek V4.1 Release",
            url: "https://api-docs.deepseek.com/updates",
            summary: "Summary from native search.",
          },
        ],
      }),
    );

    try {
      const toolResult = await WebSearch.run(
        {
          id: "call_ws_1",
          name: "WebSearch",
          input: { query: "DeepSeek V4.1" },
        },
        makeContext({ provider: "openai", model: "conversation-model" }),
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[0]).toBe("https://api.deepseek.com/v1/tools/search");
      expect(toolResult.is_error).toBeUndefined();
      expect(toolResult.tool_use_id).toBe("call_ws_1");
      expect(toolResult.content).toContain('Web search results for query: "DeepSeek V4.1"');
      expect(toolResult.content).toContain("Summary from native search.");
      expect(toolResult.content).toContain(
        'Links: [{"title":"DeepSeek V4.1 Release","url":"https://api-docs.deepseek.com/updates"}]',
      );
      expect(toolResult.content).toContain("REMINDER: You MUST include the sources above");
      expect(toolResult.meta).toMatchObject({
        kind: "web_search",
        provider: "deepseek",
        query: "DeepSeek V4.1",
        searchCount: 1,
        sources: [{ title: "DeepSeek V4.1 Release", url: "https://api-docs.deepseek.com/updates" }],
      });
    } finally {
      fetch.mockRestore();
      config.mockRestore();
    }
  });
});

const call = { id: "local-search", name: "WebSearch", input: { query: "Python documentation" } };
const source = { title: "Python", url: "https://docs.python.org/", snippet: "Python docs" };
const hit = {
  type: "web_search_result",
  ...source,
  encrypted_content: "private-ciphertext",
  page_age: "2026-10-20",
  site_name: "Python.org",
  site_icon: "https://example.org/private-icon",
};

function stream(...events: unknown[]) {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
}

function searchStream(content: unknown, text = "Search summary") {
  const start = (content_block: unknown) => ({ type: "content_block_start", content_block });
  const delta = (value: unknown) => ({ type: "content_block_delta", delta: value });
  return stream(
    start({ type: "thinking", thinking: "" }),
    delta({ type: "thinking_delta", thinking: "private-reasoning" }),
    start({ type: "server_tool_use", name: "web_search", id: "server-search", input: {} }),
    delta({ type: "input_json_delta", partial_json: '{"query":"private-query"}' }),
    start({ type: "web_search_tool_result", tool_use_id: "server-search", content }),
    start({ type: "text", text: "" }),
    delta({ type: "text_delta", text }),
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { server_tool_use: { web_search_requests: 1 } },
    },
    { type: "message_stop" },
  );
}

async function runSearch(response: Response, ctx = makeContext(), filters = {}) {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(response);
  try {
    const result = await WebSearch.run({ ...call, input: { ...call.input, ...filters } }, ctx);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.deepseek.com/anthropic/v1/messages");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      "anthropic-version": "2023-06-01",
      Authorization: `Bearer ${FIXTURE_KEY}`,
      Accept: "text/event-stream",
    });
    const body: unknown = JSON.parse(String(init?.body));
    return { body, result };
  } finally {
    fetch.mockRestore();
  }
}

describe("DeepSeek Messages WebSearch", () => {
  it.each(MODELS.map(({ id }) => id))("runs one isolated search on %s", async (model) => {
    const ctx = makeContext({ model, permissionMode: "yolo" });
    const { body, result } = await runSearch(searchStream([hit, hit]), ctx);
    expect(body).toMatchObject({
      model,
      stream: true,
      max_tokens: 32000,
      output_config: { effort: "high" },
      tool_choice: { type: "auto" },
      metadata: {
        user_id: JSON.stringify({ device_id: "", account_uuid: "", session_id: ctx.sessionId }),
      },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: `Perform a web search for the query: ${call.input.query}` },
          ],
        },
      ],
    });
    expect(body).not.toHaveProperty("thinking");
    expect(body).toHaveProperty("tools", [
      { type: "web_search_20250305", name: "web_search", max_uses: 8 },
    ]);
    expect(result.is_error).toBeUndefined();
    expect(result.tool_use_id).toBe(call.id);
    expect(result.content).toContain("Search summary");
    expect(result.content).toContain(
      'Links: [{"title":"Python","url":"https://docs.python.org/"}]',
    );
    expect(result.meta).toMatchObject({
      kind: "web_search",
      provider: "deepseek",
      searchCount: 1,
      sources: [{ ...source, date: hit.page_age }],
    });
    expect(JSON.stringify(result)).not.toMatch(/private-|server-search|encrypted_content/);

    const tools = [{ name: "WebSearch", defer_loading: true }];
    const replay = translateRequestDeepseek(
      ctx,
      [
        { role: "assistant", content: [{ type: "tool_use", ...call }] },
        { role: "user", content: [{ type: "tool_result", ...result }] },
      ],
      tools,
    );
    expect(replay).toHaveProperty("tools", tools);
    expect(replay).toHaveProperty("messages.1.content.0", {
      type: "tool_result",
      tool_use_id: call.id,
      content: result.content,
    });
    expect(JSON.stringify(replay)).not.toMatch(
      /private-|server-search|web_search_20250305|snippet/,
    );
  });

  it.each([
    "allowed_domains",
    "blocked_domains",
  ])("enforces %s even when ignored remotely", async (field) => {
    const filters = { [field]: [field === "allowed_domains" ? "python.org" : "excluded.org"] };
    const excluded = { title: "Excluded", url: "https://sub.excluded.org/" };
    const { body, result } = await runSearch(
      searchStream([hit, excluded], "See https://sub.excluded.org/"),
      makeContext(),
      filters,
    );
    expect(body).toMatchObject({ tools: [filters] });
    expect(result.meta).toMatchObject({ sources: [{ ...source, date: hit.page_age }] });
    expect(result.content).toContain(source.url);
    expect(JSON.stringify(result)).not.toContain("excluded.org");
  });

  it.each([
    ["blocked.org.", "blocked.org"],
    ["blocked.org", "blocked.org."],
  ])("normalizes DNS root dots in %s against filter %s", (host, domain) => {
    const matching = [{ url: `https://${host}/` }, { url: `https://sub.${host}/` }];
    const unrelated = { url: "https://notblocked.org/" };
    const hits = [...matching, unrelated];
    expect(filterResults(hits, [], [domain])).toEqual([unrelated]);
    expect(filterResults(hits, [domain], [])).toEqual(matching);
  });

  it.each<"low" | null>([
    "low",
    null,
  ])("respects the session effort %s or the model default", async (effort) => {
    const { body } = await runSearch(searchStream([hit]), makeContext({ effort }));
    expect(body).toHaveProperty("output_config.effort", effort ?? "max");
  });

  it("keeps an empty result group without a second search", async () => {
    const { result } = await runSearch(searchStream([], ""));
    expect(result.is_error).toBeUndefined();
    expect(result.content).toContain("No links found.");
    expect(result.meta).toMatchObject({ searchCount: 1, sources: [] });
  });

  const start = (content_block: unknown) => ({ type: "content_block_start", content_block });
  const use = { type: "server_tool_use", name: "web_search", id: "server-search" };
  const group = { type: "web_search_tool_result", tool_use_id: use.id, content: [hit] };
  const pair = [start(use), start(group)];
  const stop = { type: "message_stop" };
  const end = { type: "message_delta", delta: { stop_reason: "end_turn" } };

  it.each<[string, unknown[]]>([
    ["orphan result", [group]],
    ["out-of-order result", [group, use]],
    ["unanswered call", [use]],
    ["another tool", [{ ...use, name: "web_fetch" }, group]],
    ["missing name", [{ ...use, name: undefined }, group]],
    [
      "blank id",
      [
        { ...use, id: " " },
        { ...group, tool_use_id: " " },
      ],
    ],
    ["missing id", [{ ...use, id: undefined }, group]],
    [
      "non-string id",
      [
        { ...use, id: 1 },
        { ...group, tool_use_id: 1 },
      ],
    ],
    ["missing result id", [use, { ...group, tool_use_id: undefined }]],
    ["mismatched id", [use, { ...group, tool_use_id: "other" }]],
    ["duplicate call", [use, group, use, group]],
    ["duplicate result", [use, { ...use, id: "other" }, group, group]],
  ])("rejects %s without a second request", async (_label, blocks) => {
    const { result } = await runSearch(stream(...blocks.map(start), end, stop));
    expect(result.is_error).toBe(true);
    expect(result.meta).toBeUndefined();
    expect(result.content).not.toContain(source.url);
  });

  it("matches multiple searches by id even when results arrive in reverse order", async () => {
    const { result } = await runSearch(
      stream(
        start(use),
        start({ ...use, id: "other" }),
        start({ ...group, tool_use_id: "other", content: [] }),
        start(group),
        end,
        stop,
      ),
    );
    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({
      searchCount: 2,
      sources: [{ ...source, date: hit.page_age }],
    });
  });

  it.each<[string, Response]>([
    ["HTTP 429", new Response(`Rejected ${FIXTURE_KEY}`, { status: 429 })],
    ["before message_stop", stream(...pair, end)],
    ["stream error", stream(...pair, { error: { message: "Unsupported claim" } }, stop)],
    [
      "refusal",
      stream(...pair, { type: "message_delta", delta: { stop_reason: "refusal" } }, stop),
    ],
    [
      "pause_turn",
      stream(...pair, { type: "message_delta", delta: { stop_reason: "pause_turn" } }, stop),
    ],
    ["overloaded_error", stream({ type: "error", error: { type: "overloaded_error" } })],
    [
      "unavailable",
      searchStream({ type: "web_search_tool_result_error", error_code: "unavailable" }),
    ],
    [
      "missing",
      stream({
        type: "content_block_delta",
        delta: { type: "text_delta", text: "Unsupported claim" },
      }),
    ],
    ["malformed", new Response("data: bad-json\n\n")],
  ])("reports %s without retrying REST", async (error, response) => {
    const { result } = await runSearch(response);
    expect(result.is_error).toBe(true);
    expect(result.content).toContain(error);
    expect(result.content).not.toContain(FIXTURE_KEY);
    expect(result.content).not.toContain("Unsupported claim");
    expect(result.meta).toBeUndefined();
  });
});
