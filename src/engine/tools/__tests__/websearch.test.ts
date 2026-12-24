import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { STANDARD_SIGN_IN } from "@/engine/accounts/session-sign-in.ts";
import { getProviderConfig, listProviderConfigs } from "@/engine/contract/registry.ts";
import { defaultModelForProvider } from "@/engine/model/catalog.ts";
import * as anthropicAuth from "@/engine/providers/anthropic/auth.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as minimaxAuth from "@/engine/providers/minimax/auth.ts";
import * as zaiAuth from "@/engine/providers/zai/auth.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { searchAnthropic } from "@/engine/tools/anthropic.ts";
import { WebSearch } from "@/engine/tools/builtins/web/websearch.ts";
import { parseInput, type WebSearchPayload } from "@/engine/tools/common.ts";
import * as duckduckgo from "@/engine/tools/duckduckgo.ts";
import { readSearchStream, searchToolResult } from "@/engine/tools/websearch/common.ts";
import { searchZai } from "@/engine/tools/zai.ts";
import { HARNESS_MANIFEST } from "@/harness/composer/manifest.ts";
import searchSchema from "@/harness/tools/WebSearch/tool.json";
import * as settings from "@/kernel/config/config.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { WebSearchFallbackSelection } from "@/kernel/std/types/search.ts";
import { WEB_SEARCH_MODES } from "@/kernel/std/types/web-search-mode.ts";
import * as credentials from "@/kernel/storage/credentials.ts";

const restores: (() => void)[] = [];
beforeAll(registerAllProviders);
afterEach(() => {
  for (const restore of restores.splice(0)) restore();
});

const REMINDER =
  "REMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks.";
const links = Array.from({ length: 12 }, (_, index) => ({
  title: `Page ${index}`,
  url: `https://example.com/${index}`,
}));

function payload(overrides: Partial<WebSearchPayload> = {}): WebSearchPayload {
  return {
    query: "fixture query",
    provider: "anthropic",
    results: [],
    durationSeconds: 2,
    ...overrides,
  };
}

function stream(blocks: Record<string, unknown>[]): Response {
  const events = blocks.map((block) => ({ type: "content_block_start", content_block: block }));
  return new Response(
    [...events, { type: "message_stop" }]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
  );
}

describe("web search modes", () => {
  it("pins the mode schema and dynamic search guidance", () => {
    expect(searchSchema.inputSchema.properties.mode).toEqual({
      description:
        '"standard": the normal web search: quick and cheap; right for straightforward lookups (reference facts, official pages, documentation, well-known people, places and topics) and simple follow-up lookups. "extended": a thorough, fresh search at several times the cost and latency.',
      default: "standard",
      type: "string",
      enum: [...WEB_SEARCH_MODES],
    });
    expect(HARNESS_MANIFEST.find((entry) => entry.name === "web-search-mode")).toMatchObject({
      phase: "dynamic",
      prompt:
        'WebSearch takes a `mode`. Use "standard" by default: it is the normal search, quick and cheap. Use "extended" only when a "standard" result comes back thin, off-target or possibly outdated, or from the start for hard-to-find or niche facts, very recent events, prices and availability, and multi-step research: it is thorough and fresh but several times the cost. When you plan several searches, send them in the same turn.',
    });
  });

  it.each([
    ...WEB_SEARCH_MODES,
  ])("parses explicit %s and uses standard for omitted mode", (mode) => {
    const call = { id: "search-cedar", name: "WebSearch", input: { query: "cedar facts", mode } };
    expect(parseInput(call)).toMatchObject({ mode });
    expect(parseInput({ ...call, input: { query: "cedar facts" } })).toMatchObject({
      mode: "standard",
    });
  });

  it.each([
    "unknown",
    null,
    42,
    false,
  ])("rejects invalid mode %j before sending a request", (mode) => {
    expect(
      parseInput({ id: "search-cedar", name: "WebSearch", input: { query: "cedar facts", mode } }),
    ).toBe('mode must be "standard" or "extended"');
  });
});

describe("web search result formatting", () => {
  it("formats summaries and each search's title/URL links with the mandatory reminder", () => {
    const result = searchToolResult(
      payload({
        results: [
          "First summary",
          { tool_use_id: "search_1", content: [links[0]!] },
          "Next summary",
          { tool_use_id: "search_2", content: [links[1]!] },
        ],
        searchCount: 2,
      }),
      "call_1",
    );
    expect(result.content).toBe(
      `Web search results for query: "fixture query"\n\nFirst summary\n\nLinks: [{"title":"Page 0","url":"https://example.com/0"}]\n\nNext summary\n\nLinks: [{"title":"Page 1","url":"https://example.com/1"}]\n\n\n${REMINDER}`,
    );
    expect(result.tool_use_id).toBe("call_1");
    expect(result.meta).toMatchObject({
      kind: "web_search",
      query: "fixture query",
      provider: "anthropic",
      searchCount: 2,
      durationSeconds: 2,
      sources: links.slice(0, 2),
    });
    expect(result.content).not.toContain("durationSeconds");
    expect(result.content).not.toContain("tool_use_id");
    expect(result.content).not.toContain('"provider"');
  });

  it("counts a flat result list as one search instead of a search per hit", () => {
    const result = searchToolResult(payload({ results: ["Summary", ...links] }), "call_1");
    expect(result.meta).toMatchObject({ searchCount: 1, sources: links });
    expect(String(result.content).match(/Links:/g)).toHaveLength(1);
    expect(result.content).toContain(links[11]!.url);
  });

  it("does not count commentary between flat hits as additional searches", () => {
    const result = searchToolResult(
      payload({ results: [links[0]!, "Commentary", links[1]!] }),
      "call_1",
    );
    expect(result.meta).toMatchObject({ searchCount: 1, sources: links.slice(0, 2) });
  });

  it("includes sources supplied separately without counting them as another search", () => {
    const result = searchToolResult(
      payload({ results: ["Summary", { content: [links[0]!] }], sources: links.slice(0, 2) }),
      "call_1",
    );
    expect(result.content).toContain(links[1]!.url);
    expect(result.meta).toMatchObject({ searchCount: 1, sources: links.slice(0, 2) });
  });

  it("requires a final Sources section with markdown links in the tool description", () => {
    expect(WebSearch.schema.description).toContain(
      'After answering the user\'s question, you MUST include a "Sources:" section at the end of your response',
    );
    expect(WebSearch.schema.description).toContain(
      "In the Sources section, list all relevant URLs from the search results as markdown hyperlinks: [Title](URL)",
    );
    expect(WebSearch.schema.description).toContain(
      "This is MANDATORY - never skip including sources in your response",
    );
  });

  it("stores source metadata beside, never inside, the model-facing result block", () => {
    const result = searchToolResult(payload({ results: links }), "call_1");
    const record = JSON.parse(
      serializeRecord(
        {
          type: "tool_result",
          ts: "2026-10-20T00:00:00.000Z",
          call_id: result.tool_use_id,
          result: result.content,
          is_error: false,
          ...(result.meta ? { meta: result.meta } : {}),
        },
        new SessionChain(),
        { sessionId: "fixture", cwd: "/workspace/fixture" },
      ),
    );
    expect(record).toHaveProperty("_os.toolResultMeta", result.meta);
    expect(record).toHaveProperty("message.content", [
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: result.content,
      },
    ]);
  });

  it("retains snippets, dates and summaries without putting metadata on the wire", () => {
    const source = {
      title: "Page",
      url: "https://example.com",
      snippet: "A snippet",
      date: "2026-10-20",
    };
    const result = searchToolResult(
      payload({ results: [{ ...source, summary: "A longer summary" }, source] }),
      "call_1",
    );
    expect(result.meta).toMatchObject({ sources: [source], searchCount: 1 });
    expect(result.content).toContain("A longer summary");
    expect(result.content).toContain("A snippet");
    expect(result.content).toContain('Links: [{"title":"Page","url":"https://example.com"}]');
    expect(result.content).not.toContain('"snippet"');
  });

  it("formats empty result groups and respects an explicit zero-search count", () => {
    const result = searchToolResult(
      payload({ results: [{ content: [] }], searchCount: 0 }),
      "call_1",
    );
    expect(result.content).toBe(
      `Web search results for query: "fixture query"\n\nNo links found.\n\n\n${REMINDER}`,
    );
    expect(result.meta).toMatchObject({ sources: [], searchCount: 0 });
  });

  it("deduplicates the UI sources across search groups", () => {
    const result = searchToolResult(
      payload({
        results: [
          { content: links },
          { content: [...links, { title: "Last", url: "https://example.org" }] },
        ],
      }),
      "call_1",
    );
    expect(result.meta).toMatchObject({
      searchCount: 2,
      sources: [...links, { title: "Last", url: "https://example.org" }],
    });
  });
});

describe("MiniMax shared search results", () => {
  const context: RequestContext = {
    provider: "minimax",
    model: "MiniMax-M2.7",
    effort: "high",
    permissionMode: "default",
    sessionId: "fixture",
    cwd: "/workspace/fixture",
  };

  it("formats native sources with snippets and dates through WebSearch", async () => {
    const auth = spyOn(minimaxAuth, "requestSigning").mockResolvedValue({
      signIn: STANDARD_SIGN_IN,
      apiKey: "fixture-minimax-key",
      connection: {},
    });
    const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        base_resp: { status_code: 0 },
        organic: [
          { title: "Page", link: "https://example.com", snippet: "A snippet", date: "2026-10-20" },
        ],
      }),
    );
    restores.push(
      () => auth.mockRestore(),
      () => fetch.mockRestore(),
    );
    const result = await WebSearch.run(
      { id: "call_1", name: "WebSearch", input: { query: "fixture" } },
      context,
    );
    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({
      kind: "web_search",
      searchCount: 1,
      provider: "minimax",
      sources: [
        { title: "Page", url: "https://example.com", snippet: "A snippet", date: "2026-10-20" },
      ],
    });
    expect(result.content).toContain('Links: [{"title":"Page","url":"https://example.com"}]');
    expect(result.content).toContain(REMINDER);
  });

  it("preserves the fallback note without counting it as another search", async () => {
    const auth = spyOn(minimaxAuth, "requestSigning").mockResolvedValue({
      signIn: STANDARD_SIGN_IN,
      apiKey: "fixture-minimax-key",
      connection: {},
    });
    const fetch = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ error: { message: "Access denied" } }, { status: 403 }),
      )
      .mockResolvedValueOnce(
        Response.json({ Heading: "Page", AbstractURL: "https://example.com" }),
      );
    restores.push(
      () => auth.mockRestore(),
      () => fetch.mockRestore(),
    );
    const result = await WebSearch.run(
      { id: "call_1", name: "WebSearch", input: { query: "fixture" } },
      context,
    );
    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({
      searchCount: 1,
      provider: "minimax",
      sources: [{ title: "Page", url: "https://example.com" }],
    });
    expect(result.content).toContain(
      "MiniMax web search is not available to this account; using DuckDuckGo for this search.",
    );
    expect(result.content).toContain(REMINDER);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("WebSearch fallback routing", () => {
  const context: RequestContext = {
    provider: "openai",
    model: "conversation-model",
    effort: "high",
    permissionMode: "default",
    sessionId: "fixture",
    cwd: "/workspace/fixture",
  };
  const call = { id: "fallback-search", name: "WebSearch", input: { query: "fixture query" } };

  function selectFallback(selection?: WebSearchFallbackSelection) {
    const config = { ...settings.DEFAULT_CONFIG };
    if (selection) config.webSearchFallbackProvider = selection;
    const read = spyOn(settings, "loadConfigSync").mockReturnValue(config);
    const accounts = spyOn(credentials, "loadAll").mockResolvedValue({});
    restores.push(
      () => read.mockRestore(),
      () => accounts.mockRestore(),
    );
    return accounts;
  }

  function searchConfig(provider: ProviderId) {
    const config = getProviderConfig(provider);
    if (!config?.webSearch) throw new Error(`Missing fixture search handler: ${provider}`);
    return config;
  }

  it.each([
    undefined,
    "duckduckgo",
  ] as const)("keeps DuckDuckGo for the default %s", async (selection) => {
    const accounts = selectFallback(selection);
    const search = spyOn(duckduckgo, "searchDuckDuckGo").mockResolvedValue(payload());
    restores.push(() => search.mockRestore());
    expect((await WebSearch.run(call, context)).is_error).toBeUndefined();
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ query: call.input.query }),
      context,
    );
    expect(accounts).not.toHaveBeenCalled();
  });

  it.each([
    ...WEB_SEARCH_MODES,
  ])("uses the local fallback for %s only without hosted search", async (mode) => {
    selectFallback("duckduckgo");
    const search = spyOn(duckduckgo, "searchDuckDuckGo").mockResolvedValue(payload());
    restores.push(() => search.mockRestore());
    const request = { ...call, input: { ...call.input, mode } };
    expect((await WebSearch.run(request, context)).is_error).toBeUndefined();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ mode }), context);
    const hosted = await WebSearch.run(request, { ...context, provider: "xai", model: "grok-4.7" });
    expect(hosted.is_error).toBe(true);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("uses the active search service before a saved list with no session entry", async () => {
    const read = spyOn(settings, "loadConfigSync").mockReturnValue({
      ...settings.DEFAULT_CONFIG,
      jobs: { webSearch: ["duckduckgo"] },
    });
    const search = spyOn(searchConfig("zai"), "webSearch").mockResolvedValue(payload());
    const fallback = spyOn(duckduckgo, "searchDuckDuckGo").mockResolvedValue(payload());
    restores.push(
      () => read.mockRestore(),
      () => search.mockRestore(),
      () => fallback.mockRestore(),
    );
    const ctx = { ...context, provider: "zai" as const, model: "glm-5.4" };
    expect((await WebSearch.run(call, ctx)).is_error).toBeUndefined();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: call.input.query }), ctx);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("keeps native search even when the selected fallback is disconnected", async () => {
    const accounts = selectFallback("antigravity");
    const native = spyOn(searchConfig("anthropic"), "webSearch").mockResolvedValue(payload());
    restores.push(() => native.mockRestore());
    expect(
      (await WebSearch.run(call, { ...context, provider: "anthropic" })).is_error,
    ).toBeUndefined();
    expect(native).toHaveBeenCalledTimes(1);
    expect(accounts).not.toHaveBeenCalled();
  });

  it.each([
    ...WEB_SEARCH_MODES,
  ])("routes %s to every registered callable search without mutating the caller", async (mode) => {
    const accounts = selectFallback();
    accounts.mockResolvedValue({
      anthropic: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
      antigravity: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
      codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
      deepseek: { apiKey: "fixture" },
      kimi: { apiKey: "fixture" },
      minimax: { apiKey: "fixture" },
      zai: { apiKey: "fixture" },
    });
    const providers = listProviderConfigs().filter(
      (config) => typeof config.webSearch === "function",
    );
    expect(providers.length).toBeGreaterThan(0);
    const abort = new AbortController();
    const ctx = { ...context, abortSignal: abort.signal };
    for (const config of providers) {
      const provider = config.provider.id;
      const read = spyOn(settings, "loadConfigSync").mockReturnValue({
        ...settings.DEFAULT_CONFIG,
        webSearchFallbackProvider: provider,
      });
      const search = spyOn(config, "webSearch").mockImplementation(async (_input, routed) =>
        payload({ provider: routed.provider, results: links }),
      );
      try {
        const result = await WebSearch.run({ ...call, input: { ...call.input, mode } }, ctx);
        expect(result.is_error).toBeUndefined();
        expect(search).toHaveBeenCalledWith(
          expect.objectContaining({ query: call.input.query, toolUseId: call.id, mode }),
          {
            ...ctx,
            provider,
            model: defaultModelForProvider(provider),
            signInOverride: { provider, signInId: null },
          },
        );
        expect(result.meta).toMatchObject({ provider, sources: links });
      } finally {
        search.mockRestore();
        read.mockRestore();
      }
    }
    expect(ctx).toEqual({ ...context, abortSignal: abort.signal });
  });

  it("preserves legitimate empty native results without invoking the selected fallback", async () => {
    const accounts = selectFallback("antigravity");
    const search = spyOn(searchConfig("minimax"), "webSearch").mockResolvedValue(
      payload({ provider: "minimax" }),
    );
    restores.push(() => search.mockRestore());
    const result = await WebSearch.run(call, { ...context, provider: "minimax" });
    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({ provider: "minimax", sources: [] });
    expect(accounts).not.toHaveBeenCalled();
  });

  it("does not substitute another search when the selected fallback returns no hits", async () => {
    const accounts = selectFallback("kimi");
    accounts.mockResolvedValue({ kimi: { apiKey: "fixture" } });
    const search = spyOn(searchConfig("kimi"), "webSearch").mockResolvedValue(
      payload({ provider: "kimi" }),
    );
    const ddg = spyOn(duckduckgo, "searchDuckDuckGo");
    restores.push(
      () => search.mockRestore(),
      () => ddg.mockRestore(),
    );
    const result = await WebSearch.run(call, context);
    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({ provider: "kimi", sources: [] });
    expect(ddg).not.toHaveBeenCalled();
  });

  it.each([
    "allowed_domains",
    "blocked_domains",
  ] as const)("preserves %s and abort on a provider switch", async (field) => {
    const accounts = selectFallback("kimi");
    accounts.mockResolvedValue({ kimi: { apiKey: "fixture" } });
    const search = spyOn(searchConfig("kimi"), "webSearch").mockResolvedValue(
      payload({ provider: "kimi" }),
    );
    restores.push(() => search.mockRestore());
    const abort = new AbortController();
    await WebSearch.run(
      { ...call, input: { ...call.input, [field]: ["example.com"] } },
      { ...context, abortSignal: abort.signal },
    );
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedDomains: field === "allowed_domains" ? ["example.com"] : [],
        blockedDomains: field === "blocked_domains" ? ["example.com"] : [],
      }),
      expect.objectContaining({ provider: "kimi", abortSignal: abort.signal }),
    );
  });

  it("reports disconnected selections without sending a request or inventing a result", async () => {
    selectFallback("antigravity");
    const search = spyOn(searchConfig("antigravity"), "webSearch");
    const ddg = spyOn(duckduckgo, "searchDuckDuckGo");
    restores.push(
      () => search.mockRestore(),
      () => ddg.mockRestore(),
    );
    const result = await WebSearch.run(call, context);
    expect(result.is_error).toBe(true);
    expect(result.content).toContain(
      "Google / Gemini Grounding WebSearch fallback is not connected",
    );
    expect(result.content).toContain("/login");
    expect(result.meta).toBeUndefined();
    expect(search).not.toHaveBeenCalled();
    expect(ddg).not.toHaveBeenCalled();
  });

  it.each([
    "openai",
    "xai",
  ] as const)("reports unavailable capability from %s without recursive dispatch", async (origin) => {
    const accounts = selectFallback("xai");
    const result = await WebSearch.run(call, { ...context, provider: origin });
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("does not provide WebSearch");
    expect(accounts).not.toHaveBeenCalled();
  });

  it("keeps selected provider failures visible rather than silently searching elsewhere", async () => {
    const accounts = selectFallback("kimi");
    accounts.mockResolvedValue({ kimi: { apiKey: "fixture" } });
    const search = spyOn(searchConfig("kimi"), "webSearch").mockRejectedValue(
      new Error("Search service refused the request"),
    );
    restores.push(() => search.mockRestore());
    const result = await WebSearch.run(call, context);
    expect(result.is_error).toBe(true);
    expect(result.content).toBe("Search service refused the request");
    expect(result.meta).toBeUndefined();
  });

  it("does not send a fallback request if cancellation arrives while checking connection", async () => {
    const accounts = selectFallback("kimi");
    const waiting = Promise.withResolvers<credentials.CredentialsBundle>();
    accounts.mockReturnValue(waiting.promise);
    const search = spyOn(searchConfig("kimi"), "webSearch");
    restores.push(() => search.mockRestore());
    const abort = new AbortController();
    const pending = WebSearch.run(call, { ...context, abortSignal: abort.signal });
    abort.abort(new Error("Search cancelled during connection check"));
    waiting.resolve({ kimi: { apiKey: "fixture" } });
    const result = await pending;
    expect(result.is_error).toBe(true);
    expect(result.content).toBe("Search cancelled during connection check");
    expect(search).not.toHaveBeenCalled();
  });

  it("honors cancellation before inspecting credentials or running fallback", async () => {
    const accounts = selectFallback("antigravity");
    const abort = new AbortController();
    abort.abort(new Error("Search cancelled"));
    const result = await WebSearch.run(call, { ...context, abortSignal: abort.signal });
    expect(result.is_error).toBe(true);
    expect(result.content).toBe("Search cancelled");
    expect(accounts).not.toHaveBeenCalled();
  });
});

describe("web search streams", () => {
  it("keeps result groups and text in search order, including provider errors", async () => {
    const result = await readSearchStream(
      stream([
        { type: "text", text: " Intro " },
        { type: "server_tool_use", id: "search_1" },
        { type: "web_search_tool_result", tool_use_id: "search_1", content: links },
        { type: "text", text: " Between " },
        { type: "server_tool_use", id: "search_2" },
        {
          type: "web_search_tool_result",
          tool_use_id: "search_2",
          content: { error_code: "unavailable" },
        },
        { type: "text", text: " Final " },
      ]),
      { query: "fixture", allowedDomains: [], blockedDomains: [] },
    );
    expect(result).toEqual({
      results: [
        "Intro",
        { tool_use_id: "search_1", content: links },
        "Between",
        "Web search error: unavailable",
        "Final",
      ],
      searchCount: 2,
    });
  });

  it("counts server searches even when their result blocks are missing", async () => {
    const result = await readSearchStream(
      stream([
        { type: "server_tool_use", id: "search_1" },
        { type: "server_tool_use", id: "search_2" },
        { type: "web_search_tool_result", content: [] },
      ]),
      { query: "fixture", allowedDomains: [], blockedDomains: [] },
    );
    expect(result.searchCount).toBe(2);
  });

  it("counts result groups when server search blocks are absent", async () => {
    const result = await readSearchStream(
      stream([{ type: "web_search_tool_result", content: links }]),
      { query: "fixture", allowedDomains: [], blockedDomains: [] },
    );
    expect(result.searchCount).toBe(1);
  });

  for (const provider of ["anthropic", "zai"] as const) {
    it(`${provider} preserves more than eight links and available source details`, async () => {
      const auth =
        provider === "anthropic"
          ? spyOn(anthropicAuth, "currentRequestAuth").mockResolvedValue({
              kind: "oauth",
              credential: {
                accessToken: "fixture",
                refreshToken: "fixture-refresh",
                expiresAt: 4_000_000_000_000,
              },
            })
          : spyOn(zaiAuth, "zaiRequestSigning").mockResolvedValue({
              signIn: STANDARD_SIGN_IN,
              chatCredential: "fixture-key",
              connection: {},
            });
      const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
        stream([
          { type: "server_tool_use", id: "search_1" },
          {
            type: "web_search_tool_result",
            tool_use_id: "search_1",
            content: [
              ...links,
              links[0],
              {
                title: "Details",
                url: "https://docs.example.com/details",
                snippet: "Details snippet",
                page_age: "2026-10-20",
              },
              { title: "Excluded", url: "https://excluded.test" },
            ],
          },
          { type: "text", text: "Summary with later sources" },
        ]),
      );
      restores.push(
        () => auth.mockRestore(),
        () => fetch.mockRestore(),
      );
      const ctx: RequestContext = {
        provider,
        model: provider === "anthropic" ? "claude-opus-4-6" : "GLM-5.2",
        effort: "high",
        sessionId: "fixture",
        permissionMode: "default",
        cwd: "/workspace/fixture",
      };
      const search = provider === "anthropic" ? searchAnthropic : searchZai;
      const result = searchToolResult(
        await search(
          { query: "fixture", allowedDomains: ["example.com"], blockedDomains: [] },
          ctx,
        ),
        "call_1",
      );
      expect(result.meta).toMatchObject({
        searchCount: 1,
        sources: [
          ...links,
          {
            title: "Details",
            url: "https://docs.example.com/details",
            snippet: "Details snippet",
            date: "2026-10-20",
          },
        ],
      });
      expect(result.content).toContain(links[11]!.url);
      expect(result.content).not.toContain("excluded.test");
    });
  }
});
