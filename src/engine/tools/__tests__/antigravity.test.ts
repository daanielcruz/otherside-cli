import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as auth from "@/engine/providers/antigravity/auth.ts";
import * as fingerprint from "@/engine/providers/antigravity/fingerprint.ts";
import { encodeRequestBody } from "@/engine/providers/antigravity/wire-json.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as minimaxAuth from "@/engine/providers/minimax/auth.ts";
import { WebSearch } from "@/engine/tools/builtins/web/websearch.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import * as settings from "@/kernel/config/config.ts";
import * as delays from "@/kernel/std/sleep.ts";
import { AccountSuspendedError, ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { WEB_SEARCH_MODES } from "@/kernel/std/types/web-search-mode.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import * as credentials from "@/kernel/storage/credentials.ts";
import { searchAntigravity } from "../antigravity.ts";
import { bodyChunks, type WebSearchInput } from "../common.ts";

const CATALOG_PATH = "/v1internal:fetchAvailableModels";
const SEARCH_PATH = "/v1internal:generateContent";
const CONTEXT: RequestContext = {
  provider: "antigravity",
  model: "gemini-4-hydrogen",
  effort: "high",
  permissionMode: "default",
  sessionId: "search-fixture",
  cwd: "/workspace/fixture",
};
const INPUT: WebSearchInput = {
  query: "request fixture",
  allowedDomains: [],
  blockedDomains: [],
};
const UNAVAILABLE_RESPONSE = {
  error: { code: 503, message: "The service is currently unavailable.", status: "UNAVAILABLE" },
};
const SUMMARY_RESPONSE = {
  response: {
    candidates: [{ content: { parts: [{ text: "Search fixture answer" }] } }],
  },
};
const GROUNDED_RESPONSE = {
  response: {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            { text: "Café opens. Tea follows." },
            { text: "Unused reasoning", thought: true },
          ],
        },
        groundingMetadata: {
          webSearchQueries: ["cafe and tea hours"],
          groundingChunks: [
            { web: { uri: "https://news.example.com/cafe", title: "Cafe hours" } },
            { web: { uri: "https://docs.example.org/tea", title: "Tea hours" } },
            { web: { uri: "https://news.example.com/cafe", title: "Cafe details" } },
          ],
          groundingSupports: [
            {
              segment: { startIndex: 13, endIndex: 25, text: "Tea follows." },
              groundingChunkIndices: [1],
            },
            {
              segment: { startIndex: 0, endIndex: 12, text: "Café opens." },
              groundingChunkIndices: [0, 2],
            },
          ],
        },
      },
      {
        content: { parts: [{ text: "Unused alternative" }] },
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://unused.example.net", title: "Unused" } }],
        },
      },
    ],
  },
};

interface ReceivedRequest {
  path: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

let catalog: unknown;
let catalogStatus: number;
let searchResponse: unknown;
let searchStatus: number;
let searchHeaders: Record<string, string>;
let searchReplies: Response[];
let received: ReceivedRequest[];
let server: ReturnType<typeof Bun.serve>;
let restore: Array<() => void>;
let send: Mock<typeof transport.sendSizedRequest>;

async function sendToFixture(
  input: transport.Http1RequestInput,
  contentLengthAt: number,
): Promise<transport.Http1Response> {
  expect(input.url.origin).toBe(server.url.origin);
  expect(contentLengthAt).toBe(1);
  const headers = new Headers();
  for (const line of input.headerLines) {
    const separator = line.indexOf(":");
    headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const response = await fetch(input.url, {
    method: input.method ?? "POST",
    headers,
    body: input.payload,
    ...(input.abortSignal ? { signal: input.abortSignal } : {}),
  });
  if (!response.body) throw new Error("Fixture response body is missing");
  return {
    status: response.status,
    headers: new Map(response.headers),
    body: bodyChunks(response.body),
  };
}

beforeEach(() => {
  catalog = { webSearchModelIds: ["search-primary", "search-secondary"] };
  catalogStatus = 200;
  searchResponse = SUMMARY_RESPONSE;
  searchStatus = 200;
  searchHeaders = {};
  searchReplies = [];
  received = [];
  restore = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const body: unknown = await request.json();
      if (!isRecord(body)) throw new Error("Fixture request body must be an object");
      received.push({ path, method: request.method, headers: request.headers, body });
      if (path === CATALOG_PATH) return Response.json(catalog, { status: catalogStatus });
      if (path === SEARCH_PATH) {
        return (
          searchReplies.shift() ??
          Response.json(searchResponse, { status: searchStatus, headers: searchHeaders })
        );
      }
      return new Response("Unknown fixture route", { status: 404 });
    },
  });
  const signIn = {
    accessToken: "access-placeholder",
    refreshToken: "refresh-placeholder",
    expiresAt: 0,
    email: `${crypto.randomUUID()}@example.test`,
  };
  const tokens = spyOn(auth, "currentTokens").mockResolvedValue(signIn);
  const snapshot = spyOn(credentials, "credentialsSnapshot").mockReturnValue({
    antigravity: signIn,
  });
  const project = spyOn(auth, "resolveProjectId").mockResolvedValue("project-fixture");
  const host = spyOn(fingerprint, "backendHost").mockReturnValue(server.url.origin);
  const endpoint = spyOn(fingerprint, "generateContentUrl").mockReturnValue(
    `${server.url.origin}${SEARCH_PATH}`,
  );
  send = spyOn(transport, "sendSizedRequest").mockImplementation(sendToFixture);
  restore.push(
    () => send.mockRestore(),
    () => tokens.mockRestore(),
    () => snapshot.mockRestore(),
    () => project.mockRestore(),
    () => host.mockRestore(),
    () => endpoint.mockRestore(),
  );
});

afterEach(() => {
  for (const dispose of restore.reverse()) dispose();
  server.stop(true);
});

function searchRequest(): ReceivedRequest {
  const request = received.find((call) => call.path === SEARCH_PATH);
  if (!request) throw new Error("Search request was not sent");
  return request;
}

function interruptSearch(error: Error, failures = Number.POSITIVE_INFINITY) {
  let attempts = 0;
  send.mockImplementation((input, contentLengthAt) => {
    if (input.url.pathname === SEARCH_PATH && ++attempts <= failures) {
      return Promise.reject(error);
    }
    return sendToFixture(input, contentLengthAt);
  });
  return () => attempts;
}

function resetError(): Error {
  return Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
}

describe("grounded search request", () => {
  it.each([...WEB_SEARCH_MODES])("uses the same native grounding request for %s", async (mode) => {
    const result = await searchAntigravity({ ...INPUT, mode }, CONTEXT);

    expect(received.map((call) => call.path)).toEqual([CATALOG_PATH, SEARCH_PATH]);
    const discovery = received[0];
    expect(discovery?.method).toBe("POST");
    expect(discovery?.body).toEqual({ project: "project-fixture" });
    expect(discovery?.headers.get("authorization")).toBe("Bearer access-placeholder");
    const request = searchRequest();
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe("Bearer access-placeholder");
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(request.headers.get("user-agent")).toBe(fingerprint.userAgent());
    const envelope = {
      project: "project-fixture",
      request: {
        contents: [{ role: "user", parts: [{ text: "request fixture" }] }],
        systemInstruction: {
          role: "user",
          parts: [
            {
              text: "You are a search engine bot. You will be given a query from a user. Your task is to search the web for relevant information that will help the user. You MUST perform a web search. Do not respond or interact with the user, please respond as if they typed the query into a search bar.",
            },
          ],
        },
        tools: [{ googleSearch: { enhancedContent: { imageSearch: { maxResultCount: 5 } } } }],
        generationConfig: { candidateCount: 1 },
      },
      model: "search-primary",
      userAgent: "antigravity",
      requestType: "web_search",
    };
    expect(request.body).toEqual(envelope);
    expect(send.mock.calls[1]?.[0].payload.toString("utf8")).toBe(encodeRequestBody(envelope));
    expect(result.results).toEqual(["Search fixture answer"]);
  });

  it("passes allowed domains alongside image and generation settings", async () => {
    await searchAntigravity(
      { ...INPUT, allowedDomains: ["example.com", "docs.example.org"] },
      CONTEXT,
    );

    expect(searchRequest().body).toMatchObject({
      request: {
        tools: [
          {
            googleSearch: {
              enhancedContent: { imageSearch: { maxResultCount: 5 } },
              includedDomains: ["example.com", "docs.example.org"],
            },
          },
        ],
        generationConfig: { candidateCount: 1 },
      },
    });
    const body = searchRequest().body;
    expect(body).not.toHaveProperty("request.tools.0.googleSearch.excludeDomains");
  });

  it("keeps blocked domains out of the native search tool", async () => {
    await searchAntigravity({ ...INPUT, blockedDomains: ["example.com"] }, CONTEXT);
    expect(searchRequest().body).toHaveProperty("request.tools", [
      { googleSearch: { enhancedContent: { imageSearch: { maxResultCount: 5 } } } },
    ]);
  });

  it.each([
    {},
    { webSearchModelIds: [] },
  ])("uses the default only when the catalog has no search models: %j", async (value) => {
    catalog = value;
    await searchAntigravity(INPUT, CONTEXT);
    expect(searchRequest().body).toHaveProperty("model", "gemini-3.5-flash-lite");
  });

  it.each([
    { value: null },
    { value: [] },
    { value: { webSearchModelIds: null } },
    { value: { webSearchModelIds: "search-primary" } },
    { value: { webSearchModelIds: ["", "search-secondary"] } },
    { value: { webSearchModelIds: [42] } },
  ])("rejects malformed catalogs instead of hiding them with a default: %j", async ({ value }) => {
    catalog = value;
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/Gemini model catalog/);
    expect(received.map((call) => call.path)).toEqual([CATALOG_PATH]);
  });

  it("does not treat catalog service failures as an empty catalog", async () => {
    catalogStatus = 503;
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/503/);
    expect(received.map((call) => call.path)).toEqual([CATALOG_PATH]);
  });

  it("refreshes search model selection for each catalog response", async () => {
    await searchAntigravity(INPUT, CONTEXT);
    catalog = { webSearchModelIds: ["search-replacement"] };
    await searchAntigravity(INPUT, CONTEXT);
    const searches = received.filter((call) => call.path === SEARCH_PATH);
    expect(searches.map((call) => call.body)).toEqual([
      expect.objectContaining({ model: "search-primary" }),
      expect.objectContaining({ model: "search-replacement" }),
    ]);
  });
});

function responseWithGrounding(groundingMetadata: unknown, text = "Summary.") {
  return { response: { candidates: [{ content: { parts: [{ text }] }, groundingMetadata }] } };
}

describe("grounded search citations", () => {
  it("cites the first part of the first candidate with numbered source links", async () => {
    searchResponse = GROUNDED_RESPONSE;
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result).toEqual({
      query: "request fixture",
      provider: "antigravity",
      results: [
        "Café opens.[1][3] Tea follows.[2]\n\nSources:\n" +
          "[1] [Cafe hours](https://news.example.com/cafe)\n" +
          "[2] [Tea hours](https://docs.example.org/tea)\n" +
          "[3] [Cafe details](https://news.example.com/cafe)",
        { title: "Cafe hours", url: "https://news.example.com/cafe" },
        { title: "Tea hours", url: "https://docs.example.org/tea" },
      ],
      durationSeconds: expect.any(Number),
    });
  });

  it("formats overlapping supported segments without repeating their text", async () => {
    searchResponse = {
      response: {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  thoughtSignature: "signature-placeholder",
                  text: 'Because "release notes" can refer to many different software applications, platforms, or operating systems, please specify which product or service you are looking for (e.g., Apple iOS, Windows, OpenAI/ChatGPT, Home Assistant, Visual Studio, or another specific tool).',
                },
              ],
            },
            finishReason: "STOP",
            groundingMetadata: {
              webSearchQueries: [
                "latest release notes tech software update",
                "latest release notes 2026",
              ],
              searchEntryPoint: { renderedContent: "<div>Search suggestions</div>" },
              groundingChunks: [
                { web: { uri: "https://example.com/source-1", title: "apple.com" } },
                { web: { uri: "https://example.com/source-2", title: "microsoft.com" } },
                { web: { uri: "https://example.com/source-3", title: "openai.com" } },
                { web: { uri: "https://example.com/source-4", title: "home-assistant.io" } },
                { web: { uri: "https://example.com/source-5", title: "microsoft.com" } },
              ],
              groundingSupports: [
                { segment: { endIndex: 184 }, groundingChunkIndices: [0] },
                { segment: { endIndex: 193 }, groundingChunkIndices: [1] },
                { segment: { endIndex: 209 }, groundingChunkIndices: [2] },
                { segment: { endIndex: 225 }, groundingChunkIndices: [3] },
                { segment: { endIndex: 240 }, groundingChunkIndices: [4] },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 67, candidatesTokenCount: 84, totalTokenCount: 151 },
        modelVersion: "gemini-3.5-flash-lite",
      },
      metadata: {},
    };
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results[0]).toBe(
      'Because "release notes" can refer to many different software applications, platforms, or operating systems, please specify which product or service you are looking for (e.g., Apple iOS[1], Windows[2], OpenAI/ChatGPT[3], Home Assistant[4], Visual Studio[5], or another specific tool).' +
        "\n\nSources:\n[1] [apple.com](https://example.com/source-1)\n[2] [microsoft.com](https://example.com/source-2)\n[3] [openai.com](https://example.com/source-3)\n[4] [home-assistant.io](https://example.com/source-4)\n[5] [microsoft.com](https://example.com/source-5)",
    );
  });

  it("ignores image attachments while preserving grounded text and web sources", async () => {
    searchResponse = responseWithGrounding({
      groundingChunks: [
        { web: { uri: "https://example.com/article", title: "Article" } },
        { image: { uri: "https://images.example.com/result.png" } },
      ],
      groundingSupports: [{ segment: { endIndex: 8 }, groundingChunkIndices: [0] }],
      attachments: [
        {
          image: {
            source: { uri: "https://example.com/article", title: "Article image" },
            image: { uri: "https://images.example.com/result.png" },
          },
        },
      ],
    });
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results).toEqual([
      "Summary.[1]\n\nSources:\n[1] [Article](https://example.com/article)",
      { title: "Article", url: "https://example.com/article" },
    ]);
    expect(received.map((call) => call.path)).toEqual([CATALOG_PATH, SEARCH_PATH]);
  });

  it("reads the answer after a leading thought part and cites by part", async () => {
    searchResponse = {
      response: {
        candidates: [
          {
            content: {
              parts: [
                { text: "Planning the search.", thought: true },
                { text: "Café opens." },
                { text: " Tea follows." },
              ],
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { uri: "https://news.example.com/cafe", title: "Cafe hours" } },
                { web: { uri: "https://docs.example.org/tea", title: "Tea hours" } },
              ],
              groundingSupports: [
                { segment: { partIndex: 1, endIndex: 12 }, groundingChunkIndices: [0] },
                { segment: { partIndex: 2, endIndex: 13 }, groundingChunkIndices: [1] },
              ],
            },
          },
        ],
      },
    };
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results[0]).toBe(
      "Café opens.[1] Tea follows.[2]\n\nSources:\n" +
        "[1] [Cafe hours](https://news.example.com/cafe)\n" +
        "[2] [Tea hours](https://docs.example.org/tea)",
    );
  });

  it("returns an empty search instead of failing when the answer carries no text", async () => {
    searchResponse = {
      response: { candidates: [{ content: { parts: [{ text: "  " }] }, finishReason: "STOP" }] },
    };
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results).toEqual([]);
  });

  it("leaves a summary without grounding unchanged", async () => {
    searchResponse = responseWithGrounding(undefined, "  Search fixture answer\n");
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results).toEqual(["  Search fixture answer\n"]);
  });

  it("accepts an unwrapped generation response", async () => {
    searchResponse = SUMMARY_RESPONSE.response;
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results).toEqual(["Search fixture answer"]);
  });

  it("keeps source indices through non-web chunks and missing link fields", async () => {
    searchResponse = responseWithGrounding({
      groundingChunks: [
        null,
        { retrievedContext: { uri: "https://context.example.net" } },
        { web: {} },
        { web: { uri: "https://example.com" } },
      ],
      groundingSupports: [{ segment: { endIndex: 8 }, groundingChunkIndices: [2, 3] }],
    });
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results).toEqual([
      "Summary.[3][4]\n\nSources:\n[3] [Untitled](No URI)\n[4] [Untitled](https://example.com)",
      { title: "Untitled", url: "No URI" },
      { title: "Untitled", url: "https://example.com" },
    ]);
  });

  it("retains links for citations beyond the eighth source", async () => {
    searchResponse = responseWithGrounding({
      groundingChunks: Array.from({ length: 10 }, (_, index) => ({
        web: { uri: `https://example.com/${index + 1}`, title: `Source ${index + 1}` },
      })),
      groundingSupports: [{ segment: { endIndex: 8 }, groundingChunkIndices: [9] }],
    });
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results).toHaveLength(11);
    expect(result.results[0]).toBe(
      "Summary.[10]\n\nSources:\n" +
        Array.from(
          { length: 10 },
          (_, index) => `[${index + 1}] [Source ${index + 1}](https://example.com/${index + 1})`,
        ).join("\n"),
    );
  });

  it("filters blocked sources and their inline markers without renumbering survivors", async () => {
    searchResponse = GROUNDED_RESPONSE;
    const result = await searchAntigravity({ ...INPUT, blockedDomains: ["example.com"] }, CONTEXT);
    expect(result.results).toEqual([
      "Café opens. Tea follows.[2]\n\nSources:\n[2] [Tea hours](https://docs.example.org/tea)",
      { title: "Tea hours", url: "https://docs.example.org/tea" },
    ]);
  });

  it("keeps the summary but no sources or markers when every source is blocked", async () => {
    searchResponse = GROUNDED_RESPONSE;
    const result = await searchAntigravity(
      { ...INPUT, blockedDomains: ["example.com", "example.org"] },
      CONTEXT,
    );
    expect(result.results).toEqual(["Café opens. Tea follows."]);
  });

  it("trusts native inclusion without discarding grounding redirect links", async () => {
    searchResponse = responseWithGrounding({
      groundingChunks: [
        {
          web: {
            uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture",
            title: "Allowed source",
          },
        },
      ],
      groundingSupports: [{ segment: { endIndex: 8 }, groundingChunkIndices: [0] }],
    });
    const result = await searchAntigravity({ ...INPUT, allowedDomains: ["example.com"] }, CONTEXT);
    expect(result.results).toEqual([
      "Summary.[1]\n\nSources:\n[1] [Allowed source](https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture)",
      {
        title: "Allowed source",
        url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/fixture",
      },
    ]);
    expect(searchRequest().body).toHaveProperty("request.tools", [
      {
        googleSearch: {
          enhancedContent: { imageSearch: { maxResultCount: 5 } },
          includedDomains: ["example.com"],
        },
      },
    ]);
  });

  it("ignores malformed supports and offsets outside UTF-8 boundaries", async () => {
    searchResponse = responseWithGrounding(
      {
        groundingChunks: [{ web: { uri: "https://example.com", title: "Source" } }],
        groundingSupports: [
          null,
          {},
          { segment: null, groundingChunkIndices: [0] },
          { segment: { endIndex: 6 }, groundingChunkIndices: [] },
          { segment: { endIndex: 6 }, groundingChunkIndices: "0" },
          { segment: { endIndex: "6" }, groundingChunkIndices: [0] },
          { segment: { endIndex: -1 }, groundingChunkIndices: [0] },
          { segment: { endIndex: 9 }, groundingChunkIndices: [0] },
          { segment: { endIndex: 1.5 }, groundingChunkIndices: [0] },
          { segment: { endIndex: 4 }, groundingChunkIndices: [0] },
          { segment: { endIndex: 6 }, groundingChunkIndices: [-1, 3, null, "0", 0] },
        ],
      },
      "Café.",
    );
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results[0]).toBe("Café.[1]\n\nSources:\n[1] [Source](https://example.com)");
  });

  it("inserts a citation at the start when its segment omits the zero offset", async () => {
    searchResponse = responseWithGrounding({
      groundingChunks: [{ web: { uri: "https://example.com", title: "Source" } }],
      groundingSupports: [{ segment: {}, groundingChunkIndices: [0] }],
    });
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(result.results[0]).toBe("[1]Summary.\n\nSources:\n[1] [Source](https://example.com)");
  });

  it.each([
    { value: null },
    { value: {} },
    { value: { response: { candidates: [] } } },
    { value: { response: { candidates: [null, { content: { parts: [{ text: "Unused" }] } }] } } },
    { value: { response: { candidates: [{ content: { parts: [] } }] } } },
  ])("reports a response with no answer parts: %j", async ({ value }) => {
    searchResponse = value;
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/Gemini search returned no/);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });
});

describe("Google grounding as the WebSearch fallback", () => {
  beforeEach(() => {
    registerAllProviders();
    const read = spyOn(settings, "loadConfigSync").mockReturnValue({
      ...settings.DEFAULT_CONFIG,
      webSearchFallbackProvider: "antigravity",
    });
    const accounts = spyOn(credentials, "loadAll").mockResolvedValue({
      antigravity: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
    });
    restore.push(
      () => read.mockRestore(),
      () => accounts.mockRestore(),
    );
    searchResponse = GROUNDED_RESPONSE;
  });

  it("reuses the catalog and Code Assist grounding request with the selected provider's citations", async () => {
    const abort = new AbortController();
    const result = await WebSearch.run(
      {
        id: "fallback-grounding",
        name: "WebSearch",
        input: { query: INPUT.query, allowed_domains: ["example.com"] },
      },
      {
        ...CONTEXT,
        provider: "openai",
        model: "foreign-conversation-model",
        abortSignal: abort.signal,
      },
    );
    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({
      kind: "web_search",
      provider: "antigravity",
      sources: [
        { title: "Cafe hours", url: "https://news.example.com/cafe" },
        { title: "Tea hours", url: "https://docs.example.org/tea" },
      ],
    });
    expect(result.content).toContain("Café opens.[1][3] Tea follows.[2]");
    expect(result.content).toContain("[Tea hours](https://docs.example.org/tea)");
    expect(received.map((request) => request.path)).toEqual([CATALOG_PATH, SEARCH_PATH]);
    expect(searchRequest().body).toMatchObject({
      model: "search-primary",
      requestType: "web_search",
      request: { tools: [{ googleSearch: { includedDomains: ["example.com"] } }] },
    });
    expect(send.mock.calls.map(([request]) => request.abortSignal)).toEqual([
      abort.signal,
      abort.signal,
    ]);
  });

  it("preserves blocked domains through fallback dispatch and removes their citations", async () => {
    const result = await WebSearch.run(
      {
        id: "blocked-grounding",
        name: "WebSearch",
        input: { query: INPUT.query, blocked_domains: ["example.com"] },
      },
      { ...CONTEXT, provider: "openai" },
    );
    expect(result.is_error).toBeUndefined();
    expect(result.content).toContain("Café opens. Tea follows.[2]");
    expect(result.meta).toMatchObject({
      provider: "antigravity",
      sources: [{ title: "Tea hours", url: "https://docs.example.org/tea" }],
    });
    expect(result.content).not.toContain("https://news.example.com");
  });

  it("routes an unavailable MiniMax search through Google without changing its transport", async () => {
    const minimax = spyOn(minimaxAuth, "requestSigning").mockRejectedValue(
      new ProviderHttpError({ provider: "minimax", status: 403, body: "Access denied" }),
    );
    restore.push(() => minimax.mockRestore());
    const result = await WebSearch.run(
      { id: "minimax-grounding", name: "WebSearch", input: { query: INPUT.query } },
      { ...CONTEXT, provider: "minimax" },
    );
    expect(result.is_error).toBeUndefined();
    expect(result.content).toContain("using Google / Gemini Grounding for this search.");
    expect(result.meta).toMatchObject({ provider: "antigravity" });
    expect(received.map((request) => request.path)).toEqual([CATALOG_PATH, SEARCH_PATH]);
    expect(minimax).toHaveBeenCalledTimes(1);
  });

  it("keeps cancellation on the selected search transport without retrying another backend", async () => {
    const abort = new AbortController();
    send.mockImplementation((request, position) => {
      expect(request.abortSignal).toBe(abort.signal);
      if (request.url.pathname === SEARCH_PATH) {
        abort.abort(new Error("Grounding cancelled"));
        return Promise.reject(new Error("Grounding cancelled"));
      }
      return sendToFixture(request, position);
    });
    const result = await WebSearch.run(
      { id: "aborted-grounding", name: "WebSearch", input: { query: INPUT.query } },
      { ...CONTEXT, provider: "openai", abortSignal: abort.signal },
    );
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("Grounding cancelled");
    expect(result.meta).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("grounded search recovery", () => {
  it("recovers from a connection reset instead of failing the tool", async () => {
    const attempts = interruptSearch(resetError(), 1);
    const result = await searchAntigravity(INPUT, CONTEXT);
    expect(attempts()).toBe(2);
    expect(result.results).toEqual(["Search fixture answer"]);
  });

  it("gives up after the attempt budget rather than retrying forever", async () => {
    const attempts = interruptSearch(resetError());
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/ECONNRESET/);
    expect(attempts()).toBe(3);
  });

  it("does not retry a failure the connection cannot explain", async () => {
    const attempts = interruptSearch(new Error("malformed request envelope"));
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/malformed request envelope/);
    expect(attempts()).toBe(1);
  });

  it("retries a 503 UNAVAILABLE with an identical request before succeeding", async () => {
    searchReplies = [Response.json(UNAVAILABLE_RESPONSE, { status: 503 })];
    const result = await searchAntigravity(INPUT, CONTEXT);
    const searches = received.filter((call) => call.path === SEARCH_PATH);
    expect(searches).toHaveLength(2);
    expect(searches[1]?.body).toEqual(searches[0]?.body);
    expect(searches[0]?.body).toHaveProperty("model", "search-primary");
    expect(result.results).toEqual(["Search fixture answer"]);
  });

  it("tries the next catalog model after persistent unavailability, changing only model", async () => {
    searchReplies = Array.from({ length: 3 }, () =>
      Response.json(UNAVAILABLE_RESPONSE, { status: 503 }),
    );
    const result = await searchAntigravity(INPUT, CONTEXT);
    const searches = received.filter((call) => call.path === SEARCH_PATH);
    expect(searches.map((call) => call.body)).toEqual([
      searchRequest().body,
      searchRequest().body,
      searchRequest().body,
      { ...searchRequest().body, model: "search-secondary" },
    ]);
    expect(searches[0]?.body).toHaveProperty("model", "search-primary");
    expect(result.results).toEqual(["Search fixture answer"]);
  });

  it("tries the default after all distinct catalog models are unavailable", async () => {
    catalog = { webSearchModelIds: ["search-primary", "search-primary", "search-secondary"] };
    searchReplies = Array.from({ length: 6 }, () =>
      Response.json(UNAVAILABLE_RESPONSE, { status: 503 }),
    );
    await searchAntigravity(INPUT, CONTEXT);
    const searches = received.filter((call) => call.path === SEARCH_PATH);
    expect(searches.map((call) => call.body)).toEqual([
      ...Array.from({ length: 3 }, () => searchRequest().body),
      ...Array.from({ length: 3 }, () => ({
        ...searchRequest().body,
        model: "search-secondary",
      })),
      { ...searchRequest().body, model: "gemini-3.5-flash-lite" },
    ]);
  });

  it("bounds unavailable retries without repeating the default catalog entry", async () => {
    catalog = { webSearchModelIds: ["gemini-3.5-flash-lite"] };
    searchStatus = 503;
    searchResponse = UNAVAILABLE_RESPONSE;
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/HTTP 503/);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(3);
  });

  it("honors Retry-After when a 429 is followed by success", async () => {
    searchReplies = [
      Response.json(
        { error: { status: "RESOURCE_EXHAUSTED" } },
        {
          status: 429,
          headers: { "Retry-After": "0.4" },
        },
      ),
    ];
    const sleep = spyOn(delays, "sleep");
    restore.push(() => sleep.mockRestore());
    const started = performance.now();
    await searchAntigravity(INPUT, CONTEXT);
    expect(sleep).toHaveBeenCalledWith(400, undefined);
    expect(performance.now() - started).toBeGreaterThanOrEqual(390);
    const searches = received.filter((call) => call.path === SEARCH_PATH);
    expect(searches).toHaveLength(2);
    expect(searches[1]?.body).toEqual(searches[0]?.body);
  });

  it("does not retry before a Retry-After beyond the short wait budget", async () => {
    searchStatus = 429;
    searchHeaders = { "Retry-After": "60" };
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/HTTP 429/);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });

  it.each([
    [429, "QUOTA_EXHAUSTED"],
    [503, "SERVICE_DISABLED"],
  ] as const)("stops search on HTTP %i with %s", async (status, reason) => {
    searchStatus = status;
    searchResponse = { error: { code: status, details: [{ reason }] } };
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(`HTTP ${status}`);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });

  it("stops on a suspension even in a 503 and blocks the next search before discovery", async () => {
    searchStatus = 503;
    searchResponse = { error: { code: 503, details: [{ reason: "TOS_VIOLATION" }] } };
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow("HTTP 503");
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toBeInstanceOf(AccountSuspendedError);
    expect(received.map((call) => call.path)).toEqual([CATALOG_PATH, SEARCH_PATH]);
  });

  it.each([429, 503])("does not switch models or retry a long HTTP %i wait", async (status) => {
    searchStatus = status;
    searchResponse = { error: { code: status, details: [{ retryDelay: "60s" }] } };
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(`HTTP ${status}`);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });

  it("honors a long Retry-After even when another model is available", async () => {
    searchStatus = 503;
    searchResponse = UNAVAILABLE_RESPONSE;
    searchHeaders = { "Retry-After": "60" };
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/HTTP 503/);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });

  it("bounds 429 retries without falling back to another model", async () => {
    searchStatus = 429;
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(/HTTP 429/);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(3);
  });

  it("aborts during backoff without retrying or switching model", async () => {
    const controller = new AbortController();
    const backoff = Promise.withResolvers<void>();
    const originalSleep = delays.sleep;
    const sleep = spyOn(delays, "sleep").mockImplementation((ms, signal) => {
      const waiting = originalSleep(ms, signal);
      backoff.resolve();
      return waiting;
    });
    restore.push(() => sleep.mockRestore());
    searchStatus = 503;
    searchResponse = UNAVAILABLE_RESPONSE;
    const pending = searchAntigravity(INPUT, { ...CONTEXT, abortSignal: controller.signal });
    const failure = pending.catch((error: unknown) => error);
    await backoff.promise;
    const started = performance.now();
    controller.abort();
    expect(await failure).toMatchObject({ name: "AbortError" });
    expect(performance.now() - started).toBeLessThan(200);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });

  it.each([
    400, 401, 403, 404, 408, 422,
  ])("does not retry HTTP %i or switch models", async (status) => {
    searchStatus = status;
    searchResponse = { error: { status: "UNAVAILABLE" } };
    searchHeaders = { "Retry-After": "0" };
    await expect(searchAntigravity(INPUT, CONTEXT)).rejects.toThrow(`HTTP ${status}`);
    expect(received.filter((call) => call.path === SEARCH_PATH)).toHaveLength(1);
  });

  it("does not discover models when already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Search cancelled"));
    await expect(
      searchAntigravity(INPUT, { ...CONTEXT, abortSignal: controller.signal }),
    ).rejects.toThrow("Search cancelled");
    expect(received).toHaveLength(0);
  });

  it("does not retry an aborted search", async () => {
    const controller = new AbortController();
    send.mockImplementation((input, contentLengthAt) => {
      expect(input.abortSignal).toBe(controller.signal);
      if (input.url.pathname === SEARCH_PATH) {
        controller.abort();
        return Promise.reject(resetError());
      }
      return sendToFixture(input, contentLengthAt);
    });
    await expect(
      searchAntigravity(INPUT, { ...CONTEXT, abortSignal: controller.signal }),
    ).rejects.toThrow(/ECONNRESET/);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
