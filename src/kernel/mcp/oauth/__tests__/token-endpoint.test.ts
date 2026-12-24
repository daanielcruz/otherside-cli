import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { exchangeAuthorizationCode, refreshAccessToken } from "../token-endpoint.ts";

interface SentTokenRequest {
  url: string;
  body: URLSearchParams;
}

let restoreFetch: (() => void) | null = null;
afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
});

/** Answers token requests, redirecting the first one to `redirectTo` when given. */
function tokenServer(redirectTo?: { status: number; location: string }): SentTokenRequest[] {
  const sent: SentTokenRequest[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    sent.push({ url: String(input), body: new URLSearchParams(String(init?.body)) });
    if (redirectTo && sent.length === 1) {
      return new Response(null, {
        status: redirectTo.status,
        headers: { Location: redirectTo.location },
      });
    }
    return Response.json({ access_token: "fixture-access", token_type: "Bearer" });
  }) as typeof fetch);
  restoreFetch = () => fetchSpy.mockRestore();
  return sent;
}

function exchange(tokenEndpoint: string) {
  return exchangeAuthorizationCode({
    tokenEndpoint,
    client: { clientId: "fixture-client", clientSecret: "fixture-secret" },
    code: "fixture-code",
    codeVerifier: "fixture-verifier",
    redirectUri: "http://127.0.0.1:49152/oauth/callback",
    resource: "https://resource.example/mcp",
  });
}

describe("token endpoint URL policy", () => {
  test("a code and verifier are never posted to a plaintext remote token endpoint", async () => {
    const sent = tokenServer();

    await expect(exchange("http://auth.example/token")).rejects.toThrow(
      "the token endpoint is not allowed: plain http is allowed only on a loopback host",
    );
    expect(sent).toHaveLength(0);
  });

  test("a refresh token is never posted to a plaintext remote token endpoint", async () => {
    const sent = tokenServer();

    await expect(
      refreshAccessToken({
        tokenEndpoint: "http://auth.example/token",
        client: { clientId: "fixture-client" },
        refreshToken: "fixture-refresh",
      }),
    ).rejects.toThrow("plain http is allowed only on a loopback host");
    expect(sent).toHaveLength(0);
  });

  test.each([
    ["https://user:password@auth.example/token", "it carries credentials"],
    ["https://auth.example/token#fragment", "it has a fragment"],
    ["ftp://auth.example/token", "the ftp: scheme is not allowed"],
    ["javascript:alert(1)", "the javascript: scheme is not allowed"],
  ])("%s is refused (%s)", async (endpoint, problem) => {
    const sent = tokenServer();

    await expect(exchange(endpoint)).rejects.toThrow(problem);
    expect(sent).toHaveLength(0);
  });

  test.each([
    "http://127.0.0.1:8080/token",
    "http://[::1]:8080/token",
    "http://localhost:8080/token",
    "https://auth.example/token",
  ])("%s is allowed", async (endpoint) => {
    const sent = tokenServer();

    await exchange(endpoint);

    expect(sent.map((request) => request.url)).toEqual([endpoint]);
  });
});

describe("token endpoint redirects", () => {
  test("a same-origin 307 repeats the exchange there", async () => {
    const sent = tokenServer({ status: 307, location: "/v2/token" });

    await exchange("https://auth.example/token");

    expect(sent.map((request) => request.url)).toEqual([
      "https://auth.example/token",
      "https://auth.example/v2/token",
    ]);
    expect(sent[1]!.body.get("code_verifier")).toBe("fixture-verifier");
  });

  test.each([
    "https://other.example/token",
    "http://auth.example/token",
  ])("secrets are never re-sent to %s", async (location) => {
    const sent = tokenServer({ status: 307, location });

    await expect(exchange("https://auth.example/token")).rejects.toThrow("refused");
    expect(sent).toHaveLength(1);
  });
});

describe("token endpoint refusals", () => {
  function refusingTokenServer(body: Record<string, unknown>): void {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json(body, { status: 400 }),
    );
    restoreFetch = () => fetchSpy.mockRestore();
  }

  test("report the status and error code, never the server's text", async () => {
    refusingTokenServer({ error: "invalid_client", error_description: "echo fixture-secret" });

    await expect(exchange("https://auth.example/token")).rejects.toThrow(
      /^token endpoint HTTP 400 \(invalid_client\)$/,
    );
  });

  test.each([
    ["a quote", 'invalid"client'],
    ["an overlong code", "x".repeat(65)],
    ["a non-string code", 42],
  ])("drop an error code with %s", async (_label, error) => {
    refusingTokenServer({ error });

    await expect(exchange("https://auth.example/token")).rejects.toThrow(
      /^token endpoint HTTP 400$/,
    );
  });
});
