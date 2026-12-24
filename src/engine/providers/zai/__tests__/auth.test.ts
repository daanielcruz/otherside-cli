import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { beginLogin, currentZaiChatCredential } from "../auth.ts";

let configDir: string;
let previousConfigDir: string | undefined;
const originalFetch = global.fetch;

describe("zai OAuth authentication", () => {
  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "glm-oauth-test-"));
    previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(configDir);
  });

  it("uses the server-authorized URL and resolves the ready account into a chat key", async () => {
    const authorizeUrl =
      "https://chat.z.ai/api/oauth/authorize?redirect_uri=https%3A%2F%2Fzcode.z.ai%2Ffixture-callback&state=fixture-state";
    const calls: string[] = [];
    global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      calls.push(urlStr);
      if (urlStr.endsWith("/oauth/cli/init")) {
        expect(JSON.parse(String(init?.body))).toEqual({ provider: "zai" });
        return Promise.resolve(
          Response.json({
            code: 0,
            data: {
              flow_id: "fixture-flow",
              authorize_url: authorizeUrl,
              expires_at: Math.floor(Date.now() / 1000) + 120,
              poll_interval_sec: 1,
            },
          }),
        );
      }
      if (urlStr.includes("/oauth/cli/poll/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                status: "ready",
                token: "jwt.new",
                zai: { access_token: "zai.new" },
                user: { user_id: "u1", email: "u@example.test" },
              },
            }),
            { status: 200 },
          ),
        );
      }
      if (urlStr.includes("auth/z/login")) {
        return Promise.resolve(
          new Response(JSON.stringify({ data: { access_token: "biz.token" } }), { status: 200 }),
        );
      }
      if (urlStr.includes("getCustomerInfo")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                organizations: [{ organizationId: "org-1", projects: [{ projectId: "proj-1" }] }],
              },
            }),
            { status: 200 },
          ),
        );
      }
      if (urlStr.endsWith("/api_keys/ak-test/access_tokens")) {
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer biz.token");
        expect(JSON.parse(String(init?.body))).toEqual({
          clientType: "zcode",
          clientVersion: "0.0.0-dev",
        });
        return Promise.resolve(
          Response.json({
            code: 200,
            data: {
              accessToken: "fixture-chat",
              tokenType: "Bearer",
              expiresIn: 3600,
              expiresAt: Date.now() + 3600000,
            },
          }),
        );
      }
      if (urlStr.includes("api_keys")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: [{ apiKey: "ak-test", secretKey: "*****", name: "zcode-api-key" }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    }) as unknown as typeof fetch;

    const flow = await beginLogin();
    expect(flow.url).toBe(authorizeUrl);
    expect(typeof flow.cancel).toBe("function");
    const creds = await flow.result;

    expect(creds).toEqual({
      zcodeJwtToken: "jwt.new",
      zaiAccessToken: "biz.token",
      user: { user_id: "u1", email: "u@example.test" },
    });
    await expect(currentZaiChatCredential()).resolves.toBe("fixture-chat");
    expect(calls.filter((url) => url.endsWith("/access_tokens"))).toHaveLength(1);
    expect(calls.some((url) => url.includes("/copy/"))).toBe(false);
    expect(calls.some((url) => url.includes("/oauth/token"))).toBe(false);
    expect(calls.some((url) => url.includes("/oauth/cli/poll/fixture-flow"))).toBe(true);
  });

  it("uses a cached project API key even after the OAuth token expiry", async () => {
    await saveFor("zai", {
      zcodeJwtToken: "jwt.old",
      zaiAccessToken: "zai.old",
      apiKey: "ak-test.sk-test",
      expiresAt: 1,
    });

    await expect(currentZaiChatCredential()).resolves.toBe("ak-test.sk-test");
  });
});
