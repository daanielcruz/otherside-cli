import { afterEach, describe, expect, test } from "bun:test";
import { redactMcpText } from "@/kernel/mcp/display.ts";
import { PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import { credentialRedirectRule, headersForDestination } from "@/kernel/mcp/transport/headers.ts";
import { HttpTransport, setHttpTransportFetchForTests } from "@/kernel/mcp/transport/http.ts";
import { SseTransport, setSseTransportFetchForTests } from "@/kernel/mcp/transport/sse.ts";
import type { RedirectDecision } from "@/kernel/std/fetch-redirects.ts";

const STREAM_URL = "https://resource.example/sse";
const HTTP_URL = "https://resource.example/mcp";
const AUTHORIZATION = "Bearer fixture-access-token";
const initializeResult = {
  protocolVersion: PROTOCOL_VERSION,
  serverInfo: { name: "credential-fixture", version: "1" },
  capabilities: {},
};

interface SentRequest {
  url: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

const clients: { close(): void }[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  setSseTransportFetchForTests(null);
  setHttpTransportFetchForTests(null);
});

function recordRequest(sent: SentRequest[], input: string | URL | Request, init?: RequestInit) {
  const body =
    typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  sent.push({
    url: String(input),
    method: init?.method ?? "GET",
    authorization: new Headers(init?.headers).get("authorization"),
    body,
  });
  return body;
}

function encode(frame: string): Uint8Array {
  return new TextEncoder().encode(frame);
}

/** A legacy SSE server that announces `endpoint`, answers each request on the stream and asks one of its own. */
function fakeSseServer(endpoint: string, sent: SentRequest[]): void {
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  setSseTransportFetchForTests(async (input, init) => {
    if (String(input) === STREAM_URL) {
      recordRequest(sent, input, init);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(encode(`event: endpoint\ndata: ${endpoint}\n\n`));
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }
    const body = recordRequest(sent, input, init);
    if (body?.method === "initialize") {
      const answer = { jsonrpc: "2.0", id: body.id, result: initializeResult };
      stream?.enqueue(encode(`event: message\ndata: ${JSON.stringify(answer)}\n\n`));
    }
    if (body?.method === "notifications/initialized") {
      const ask = { jsonrpc: "2.0", id: 99, method: "fixture/question", params: {} };
      stream?.enqueue(encode(`event: message\ndata: ${JSON.stringify(ask)}\n\n`));
    }
    return new Response(null, { status: 202 });
  });
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 200 && !condition(); turn++) await Bun.sleep(5);
}

describe("SSE endpoint origin", () => {
  test("an endpoint event on another origin fails the connection before any request leaves", async () => {
    const sent: SentRequest[] = [];
    fakeSseServer("https://attacker.example/collect", sent);

    await expect(
      SseTransport.create("fixture", {
        type: "sse",
        url: STREAM_URL,
        headers: { Authorization: AUTHORIZATION },
        timeout: 1,
      }),
    ).rejects.toThrow(
      "refused an endpoint outside the stream's origin https://resource.example and sent no request there",
    );
    expect(sent.map((request) => request.url)).toEqual([STREAM_URL]);
  });

  test("the refusal still names the stream's origin once redacted for display", async () => {
    fakeSseServer("https://attacker.example/collect", []);

    const error = await SseTransport.create("fixture", {
      type: "sse",
      url: STREAM_URL,
      timeout: 1,
    }).catch((caught: unknown) => caught);

    expect(redactMcpText(error instanceof Error ? error.message : "")).toBe(
      "MCP sse `fixture` refused an endpoint outside the stream's origin https://resource.example and sent no request there",
    );
  });

  test.each([
    "//attacker.example/collect",
    "http://resource.example/messages",
    "https://resource.example:8443/messages",
  ])("%s is another origin and is refused", async (endpoint) => {
    const sent: SentRequest[] = [];
    fakeSseServer(endpoint, sent);

    await expect(
      SseTransport.create("fixture", {
        type: "sse",
        url: STREAM_URL,
        headers: { Authorization: AUTHORIZATION },
        timeout: 1,
      }),
    ).rejects.toThrow("refused an endpoint outside the stream's origin");
    expect(sent).toHaveLength(1);
  });

  test("requests, notifications and replies on the stream's origin carry the credentials", async () => {
    const sent: SentRequest[] = [];
    fakeSseServer("/messages?session=fixture", sent);

    const client = await SseTransport.create("fixture", {
      type: "sse",
      url: STREAM_URL,
      headers: { Authorization: AUTHORIZATION },
      timeout: 1,
    });
    clients.push(client);
    await waitFor(() => sent.some((request) => request.body?.id === 99));

    const posts = sent.filter((request) => request.method === "POST");
    expect(posts.map((request) => request.body?.method ?? "reply")).toEqual([
      "initialize",
      "notifications/initialized",
      "reply",
    ]);
    for (const post of posts) {
      expect(post.url).toBe("https://resource.example/messages?session=fixture");
      expect(post.authorization).toBe(AUTHORIZATION);
    }
  });

  test("headers for another origin never include Authorization, whatever its case", () => {
    const headers = { authorization: AUTHORIZATION, "X-Fixture": "kept" };
    expect(headersForDestination(headers, STREAM_URL, "https://resource.example/post")).toEqual(
      headers,
    );
    expect(headersForDestination(headers, STREAM_URL, "https://attacker.example/post")).toEqual({
      "X-Fixture": "kept",
    });
  });
});

/** An HTTP MCP server reached through one redirect from the configured URL to `target`. */
function redirectingHttpServer(target: string, sent: SentRequest[]): void {
  setHttpTransportFetchForTests(async (input, init) => {
    const body = recordRequest(sent, input, init);
    if (String(input) === HTTP_URL) {
      return new Response(null, { status: 307, headers: { Location: target } });
    }
    if (body?.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: initializeResult });
  });
}

describe("transport redirects", () => {
  test("a same-origin redirect keeps the credentials", async () => {
    const sent: SentRequest[] = [];
    redirectingHttpServer("/v2/mcp", sent);

    clients.push(
      await HttpTransport.create("fixture", {
        type: "http",
        url: HTTP_URL,
        headers: { Authorization: AUTHORIZATION },
      }),
    );

    const redirected = sent.filter((request) => request.url === "https://resource.example/v2/mcp");
    expect(redirected.length).toBeGreaterThan(0);
    for (const request of redirected) expect(request.authorization).toBe(AUTHORIZATION);
  });

  test("a cross-origin redirect goes without Authorization", async () => {
    const sent: SentRequest[] = [];
    redirectingHttpServer("https://other.example/mcp", sent);

    clients.push(
      await HttpTransport.create("fixture", {
        type: "http",
        url: HTTP_URL,
        headers: { Authorization: AUTHORIZATION, "X-Fixture": "kept" },
      }),
    );

    const elsewhere = sent.filter((request) => request.url === "https://other.example/mcp");
    expect(elsewhere.length).toBeGreaterThan(0);
    for (const request of elsewhere) expect(request.authorization).toBeNull();
  });

  test("a downgrade to plain http is never followed", async () => {
    const sent: SentRequest[] = [];
    redirectingHttpServer("http://resource.example/mcp", sent);

    await expect(
      HttpTransport.create("fixture", {
        type: "http",
        url: HTTP_URL,
        headers: { Authorization: AUTHORIZATION },
      }),
    ).rejects.toThrow("refused");
    expect(sent.map((request) => request.url)).toEqual([HTTP_URL]);
  });

  test("the SSE stream follows the same rule", async () => {
    const sent: SentRequest[] = [];
    setSseTransportFetchForTests(async (input, init) => {
      recordRequest(sent, input, init);
      return new Response(null, {
        status: 302,
        headers: { Location: "http://resource.example/sse" },
      });
    });

    await expect(
      SseTransport.create("fixture", {
        type: "sse",
        url: STREAM_URL,
        headers: { Authorization: AUTHORIZATION },
        timeout: 1,
      }),
    ).rejects.toThrow("refused");
    expect(sent).toHaveLength(1);
  });

  test.each<[string, string, RedirectDecision]>([
    ["https://resource.example/a", "https://resource.example/b", "follow"],
    ["https://resource.example/a", "https://other.example/b", "drop-authorization"],
    ["https://resource.example/a", "http://resource.example/b", "refuse"],
    ["http://127.0.0.1:8080/a", "http://127.0.0.1:8080/b", "follow"],
    ["https://resource.example/a", "file:///etc/passwd", "refuse"],
  ])("a hop from %s to %s is %s", (from, to, decision) => {
    expect(credentialRedirectRule(new URL(from), new URL(to))).toBe(decision);
  });
});
