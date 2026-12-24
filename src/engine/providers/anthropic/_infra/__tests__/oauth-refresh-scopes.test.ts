import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LOGIN_SCOPES,
  REFRESH_SCOPES,
  VOICE_SCOPE,
} from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import {
  createAnthropicOAuth,
  ScopeNotGrantedError,
} from "@/engine/providers/anthropic/_infra/oauth.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { loadFor, saveFor } from "@/kernel/storage/credentials.ts";

const originalFetch = globalThis.fetch;
// Credential material is never written outside a home this test owns and removes.
let credentialHome: string | undefined;
let savedConfigDir: string | undefined;

const GRANTED_SCOPES = [
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
];

interface TokenRequest {
  scope: string;
  userAgent: string;
}

function tokenGrant(scope: string): Response {
  return new Response(
    JSON.stringify({
      token_type: "Bearer",
      access_token: "fresh_token",
      refresh_token: "fresh_refresh_token",
      expires_in: 3600,
      scope,
      token_uuid: "tok",
    }),
    { status: 200 },
  );
}

function captureTokenRequests(responses: Response[]): TokenRequest[] {
  const requests: TokenRequest[] = [];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { scope: string };
    const headers = init?.headers as Record<string, string>;
    requests.push({ scope: body.scope, userAgent: headers["User-Agent"] ?? "" });
    return responses.shift() ?? new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;
  return requests;
}

async function storeExpiredTokens(scopes: string[]): Promise<void> {
  await storeTokens(scopes, Date.now() - 1000);
}

async function storeTokens(scopes: string[], expiresAt: number): Promise<void> {
  await saveFor("anthropic", {
    accessToken: "stale_token",
    refreshToken: "refresh_token",
    expiresAt,
    scopes,
  });
}

/** A token service that rotates the refresh token on each renewal; returns the ones it was sent. */
function answerRenewalsByScope(answers: { voice: "granted" | "refused" }): string[] {
  const spent: string[] = [];
  globalThis.fetch = mock(async (_input: unknown, init?: RequestInit) => {
    const { refresh_token, scope } = JSON.parse(String(init?.body)) as {
      refresh_token: string;
      scope: string;
    };
    if (scope.includes(VOICE_SCOPE) && answers.voice === "refused")
      return new Response('{"error":"invalid_scope"}', { status: 400 });
    spent.push(refresh_token);
    return Response.json({
      token_type: "Bearer",
      access_token: `access_${spent.length}`,
      refresh_token: `refresh_${spent.length}`,
      expires_in: 3600,
      scope,
      token_uuid: "tok",
    });
  }) as unknown as typeof fetch;
  return spent;
}

const VOICE_REQUEST = [...REFRESH_SCOPES, VOICE_SCOPE].join(" ");

beforeEach(() => {
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  credentialHome = mkdtempSync(join(tmpdir(), "otherside-anthropic-scopes-"));
  process.env.OTHERSIDE_CONFIG_DIR = credentialHome;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (credentialHome !== undefined) removeScratch(credentialHome);
  credentialHome = undefined;
});

describe("Anthropic OAuth scopes", () => {
  it("asks for user:plugins last on login and refresh", () => {
    expect(LOGIN_SCOPES).toEqual(["org:create_api_key", ...GRANTED_SCOPES, "user:plugins"]);
    expect(REFRESH_SCOPES).toEqual([...GRANTED_SCOPES, "user:plugins"]);
  });

  it("refreshes with the full scope set under the client's user agent", async () => {
    await storeExpiredTokens(GRANTED_SCOPES);
    const requests = captureTokenRequests([tokenGrant(REFRESH_SCOPES.join(" "))]);
    const tokens = await createAnthropicOAuth().currentTokens();
    expect(tokens.accessToken).toBe("fresh_token");
    expect(requests).toEqual([{ scope: REFRESH_SCOPES.join(" "), userAgent: "axios/1.15.2" }]);
  });

  it("refreshes with the granted scopes when the full set is refused as invalid_scope", async () => {
    await storeExpiredTokens(GRANTED_SCOPES);
    const requests = captureTokenRequests([
      new Response('{"error":"invalid_scope"}', { status: 400 }),
      tokenGrant(GRANTED_SCOPES.join(" ")),
    ]);
    const tokens = await createAnthropicOAuth().currentTokens();
    expect(tokens.accessToken).toBe("fresh_token");
    expect(requests.map((request) => request.scope)).toEqual([
      REFRESH_SCOPES.join(" "),
      GRANTED_SCOPES.join(" "),
    ]);
  });

  it("does not retry invalid_scope for a token without inference", async () => {
    await storeExpiredTokens(["user:profile"]);
    const requests = captureTokenRequests([
      new Response('{"error":"invalid_scope"}', { status: 400 }),
    ]);
    await expect(createAnthropicOAuth().currentTokens()).rejects.toThrow(/invalid_scope/);
    expect(requests).toHaveLength(1);
  });

  it("keeps user:voice on an ordinary refresh once the token carries it", async () => {
    await storeExpiredTokens([...GRANTED_SCOPES, VOICE_SCOPE]);
    const requests = captureTokenRequests([tokenGrant(VOICE_REQUEST)]);
    await createAnthropicOAuth().currentTokens();
    expect(requests.map((request) => request.scope)).toEqual([VOICE_REQUEST]);
  });

  it("never asks for user:voice on an ordinary refresh", async () => {
    await storeExpiredTokens(GRANTED_SCOPES);
    const requests = captureTokenRequests([tokenGrant(REFRESH_SCOPES.join(" "))]);
    await createAnthropicOAuth().currentTokens();
    expect(requests[0]?.scope).not.toContain(VOICE_SCOPE);
  });

  it("asks for user:voice after the refresh set and saves the granted tokens", async () => {
    await storeTokens(GRANTED_SCOPES, Date.now() + 3_600_000);
    const requests = captureTokenRequests([tokenGrant(VOICE_REQUEST)]);
    const tokens = await createAnthropicOAuth().voiceTokens();
    expect(requests.map((request) => request.scope)).toEqual([VOICE_REQUEST]);
    expect(tokens.scopes).toContain(VOICE_SCOPE);
    const stored = (await loadFor("anthropic")) as { refreshToken: string } | null;
    expect(stored?.refreshToken).toBe("fresh_refresh_token");
  });

  it("returns tokens that already carry user:voice without a request", async () => {
    await storeTokens([...GRANTED_SCOPES, VOICE_SCOPE], Date.now() + 3_600_000);
    const requests = captureTokenRequests([]);
    const tokens = await createAnthropicOAuth().voiceTokens();
    expect(tokens.accessToken).toBe("stale_token");
    expect(requests).toEqual([]);
  });

  it("refuses when the renewal does not grant user:voice", async () => {
    await storeTokens(GRANTED_SCOPES, Date.now() + 3_600_000);
    captureTokenRequests([tokenGrant(REFRESH_SCOPES.join(" "))]);
    await expect(createAnthropicOAuth().voiceTokens()).rejects.toBeInstanceOf(ScopeNotGrantedError);
  });

  it("refuses when the token service rejects user:voice as invalid_scope", async () => {
    await storeTokens(GRANTED_SCOPES, Date.now() + 3_600_000);
    captureTokenRequests([new Response('{"error":"invalid_scope"}', { status: 400 })]);
    await expect(createAnthropicOAuth().voiceTokens()).rejects.toBeInstanceOf(ScopeNotGrantedError);
  });

  it("never posts the same refresh token twice when a refresh and a voice grant overlap", async () => {
    for (const order of [
      ["plain", "voice"],
      ["voice", "plain"],
    ] as const) {
      await storeExpiredTokens(GRANTED_SCOPES);
      const spent = answerRenewalsByScope({ voice: "granted" });
      const flow = createAnthropicOAuth();
      const start = { plain: () => flow.currentTokens(), voice: () => flow.voiceTokens() };
      const results = await Promise.all(order.map((kind) => start[kind]()));
      expect(results[order.indexOf("voice")]?.scopes).toContain(VOICE_SCOPE);
      expect(results[order.indexOf("plain")]?.accessToken).toStartWith("access_");
      expect(new Set(spent).size).toBe(spent.length);
    }
  });

  it("keeps an ordinary renewal working when the overlapping voice grant is refused", async () => {
    for (const order of [
      ["plain", "voice"],
      ["voice", "plain"],
    ] as const) {
      await storeExpiredTokens(GRANTED_SCOPES);
      answerRenewalsByScope({ voice: "refused" });
      const flow = createAnthropicOAuth();
      const start = { plain: () => flow.currentTokens(), voice: () => flow.voiceTokens() };
      const results = await Promise.allSettled(order.map((kind) => start[kind]()));
      expect(results[order.indexOf("plain")]?.status).toBe("fulfilled");
      expect(results[order.indexOf("voice")]).toMatchObject({
        status: "rejected",
        reason: expect.any(ScopeNotGrantedError),
      });
    }
  });
});
