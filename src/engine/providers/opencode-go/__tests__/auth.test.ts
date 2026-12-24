import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { runLogout } from "@/engine/contract/login.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import {
  Auth,
  beginLogin,
  currentOpenCodeGoSigning,
  envApiKey,
  forceRefreshTokens,
  logoutOpenCodeGo,
  NO_GO_SUBSCRIPTION_MESSAGE,
  nextPollIntervalMs,
  opencodeGoApiKeyForm,
  REFRESH_SAFETY_MARGIN_MS,
  resolveVerificationUri,
} from "@/engine/providers/opencode-go/auth.ts";
import { openCodeGoExtraSignIns } from "@/engine/providers/opencode-go/extra-sign-ins.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  isOpenCodeGoApiKeyCredential,
  isOpenCodeGoOAuthCredential,
  loadFor,
  type OpenCodeGoTokens,
  saveFor,
} from "@/kernel/storage/credentials.ts";

let tempConfigDir: string;
let prevConfigDir: string | undefined;
let prevCanonicalEnv: string | undefined;
let prevVendorEnv: string | undefined;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  bootstrapLlmApiRegistry();
  tempConfigDir = mkdtempSync(join(tmpdir(), "opencode-go-auth-test-"));
  prevConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  prevCanonicalEnv = process.env.OTHERSIDE_OPENCODE_GO_API_KEY;
  prevVendorEnv = process.env.OPENCODE_API_KEY;
  process.env.OTHERSIDE_CONFIG_DIR = tempConfigDir;
  delete process.env.OTHERSIDE_OPENCODE_GO_API_KEY;
  delete process.env.OPENCODE_API_KEY;
  resetDevtoolsForTest();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
  resetDevtoolsForTest();
  if (prevConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = prevConfigDir;
  if (prevCanonicalEnv === undefined) delete process.env.OTHERSIDE_OPENCODE_GO_API_KEY;
  else process.env.OTHERSIDE_OPENCODE_GO_API_KEY = prevCanonicalEnv;
  if (prevVendorEnv === undefined) delete process.env.OPENCODE_API_KEY;
  else process.env.OPENCODE_API_KEY = prevVendorEnv;
  removeScratch(tempConfigDir);
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("resolveVerificationUri", () => {
  it("resolves relative console paths against the console origin", () => {
    expect(resolveVerificationUri("/console/device")).toBe("https://opencode.ai/console/device");
    expect(resolveVerificationUri("device?code=ABCD-1234")).toBe(
      "https://opencode.ai/console/device?code=ABCD-1234",
    );
  });

  it("rejects cross-origin verification URIs", () => {
    expect(() => resolveVerificationUri("https://evil.example/console/device")).toThrow(
      /origin mismatch/i,
    );
  });
});

describe("OAuth device flow", () => {
  it("completes device code polling with pending retry, entitlement check, and user/org metadata", async () => {
    let tokenPolls = 0;
    const seenUrls: string[] = [];

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);

      if (url.endsWith("/console/auth/device/code")) {
        expect(init?.redirect).toBe("manual");
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(parsed).toEqual({ client_id: "otherside", supports_org_scope: true });
        return jsonResponse({
          device_code: "dev_fixture_code",
          user_code: "ABCD-EFGH",
          verification_uri: "/console/device",
          verification_uri_complete: "/console/device?user_code=ABCD-EFGH",
          expires_in: 600,
          interval: 0.01,
        });
      }

      if (url.endsWith("/console/auth/device/token")) {
        tokenPolls += 1;
        if (tokenPolls === 1) {
          return jsonResponse({ error: "authorization_pending" }, 400);
        }
        return jsonResponse({
          access_token: "oc_oauth_access_1",
          refresh_token: "oc_oauth_refresh_1",
          expires_in: 3600,
          org_id: "org_fixture_1",
        });
      }

      if (url.endsWith("/inference/go/v1/usage")) {
        const auth = new Headers(init?.headers).get("authorization");
        expect(auth).toBe("Bearer oc_oauth_access_1");
        return jsonResponse({
          usage: {
            rolling: { status: "ok", percent: 5, resetsAt: "2026-12-19T10:00:00.000Z" },
          },
        });
      }

      if (url.endsWith("/console/api/user")) {
        return jsonResponse({ id: "usr_fixture_1", email: "user@example.com" });
      }

      if (url.endsWith("/console/api/orgs")) {
        return jsonResponse([
          { id: "org_other", name: "Other Org" },
          { id: "org_fixture_1", name: "Workspace Alpha" },
        ]);
      }

      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const handle = await beginLogin();
    expect(handle.userCode).toBe("ABCD-EFGH");
    expect(handle.verificationUrl).toBe("https://opencode.ai/console/device");
    expect(handle.url).toBe("https://opencode.ai/console/device?user_code=ABCD-EFGH");
    expect(handle.message).toContain("ABCD-EFGH");

    const tokens = await handle.result;
    expect(tokenPolls).toBe(2);
    expect(tokens.accessToken).toBe("oc_oauth_access_1");
    expect(tokens.refreshToken).toBe("oc_oauth_refresh_1");
    expect(tokens.accountId).toBe("usr_fixture_1");
    expect(tokens.accountEmail).toBe("user@example.com");
    expect(tokens.orgId).toBe("org_fixture_1");
    expect(tokens.orgName).toBe("Workspace Alpha");

    const stored = await loadFor("opencode-go");
    expect(isOpenCodeGoOAuthCredential(stored)).toBe(true);
    if (isOpenCodeGoOAuthCredential(stored)) {
      expect(stored.accessToken).toBe("oc_oauth_access_1");
      expect(stored.orgName).toBe("Workspace Alpha");
    }
    expect(seenUrls.some((u) => u.endsWith("/inference/go/v1/usage"))).toBe(true);
  });

  it("rejects OAuth login and stores nothing when workspace lacks OpenCode Go entitlement (HTTP 403)", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/console/auth/device/code")) {
        return jsonResponse({
          device_code: "dev_code",
          user_code: "WXYZ-1234",
          verification_uri: "/console/device",
          interval: 0.01,
        });
      }
      if (url.endsWith("/console/auth/device/token")) {
        return jsonResponse({
          access_token: "oc_no_go_token",
          refresh_token: "oc_no_go_refresh",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/inference/go/v1/usage")) {
        return jsonResponse({ name: "EntitlementError", message: "No active Go plan" }, 403);
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const handle = await beginLogin();
    await expect(handle.result).rejects.toThrow(NO_GO_SUBSCRIPTION_MESSAGE);
    expect(await loadFor("opencode-go")).toBeNull();
  });

  it("rejects unexpected 3xx redirects from the device code endpoint", async () => {
    globalThis.fetch = mock(
      async () => new Response(null, { status: 302 }),
    ) as unknown as typeof fetch;
    await expect(beginLogin()).rejects.toThrow(/redirected unexpectedly/i);
  });

  it("increases polling interval by 5s on slow_down and handles access_denied / expired_token", async () => {
    expect(nextPollIntervalMs(5_000, "authorization_pending")).toBe(5_000);
    expect(nextPollIntervalMs(5_000, "slow_down")).toBe(10_000);

    for (const [wireError, expectedPattern] of [
      ["access_denied", /denied/i],
      ["expired_token", /expired/i],
    ] as const) {
      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/console/auth/device/code")) {
          return jsonResponse({
            device_code: "dev_code",
            user_code: "ERR-0001",
            verification_uri: "/console/device",
            interval: 0.01,
          });
        }
        return jsonResponse({ error: wireError }, 400);
      }) as unknown as typeof fetch;

      const handle = await beginLogin();
      await expect(handle.result).rejects.toThrow(expectedPattern);
    }
  });

  it("succeeds even if best-effort user/orgs metadata endpoints fail", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/console/auth/device/code")) {
        return jsonResponse({
          device_code: "dev_code",
          user_code: "META-0001",
          verification_uri: "/console/device",
          interval: 0.01,
        });
      }
      if (url.endsWith("/console/auth/device/token")) {
        return jsonResponse({
          access_token: "oc_access_meta",
          refresh_token: "oc_refresh_meta",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/inference/go/v1/usage")) return jsonResponse({ usage: {} }, 200);
      return new Response("internal error", { status: 500 });
    }) as unknown as typeof fetch;

    const handle = await beginLogin();
    const tokens = await handle.result;
    expect(tokens.accessToken).toBe("oc_access_meta");
    expect(tokens.accountEmail).toBeUndefined();
  });
});

describe("single-use rotating refresh token", () => {
  it("refreshes once under lock when near expiry and persists the rotated refresh token", async () => {
    const expiring: OpenCodeGoTokens = {
      accessToken: "oc_access_old",
      refreshToken: "oc_refresh_old",
      expiresAt: Date.now() + REFRESH_SAFETY_MARGIN_MS - 1_000,
      accountId: "usr_1",
      accountEmail: "user@example.com",
      orgId: "org_1",
      orgName: "Acme",
    };
    await saveFor("opencode-go", expiring);

    let refreshCalls = 0;
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toContain("/console/auth/device/token");
      refreshCalls += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        grant_type: "refresh_token",
        refresh_token: "oc_refresh_old",
        client_id: "otherside",
      });
      return jsonResponse({
        access_token: "oc_access_new",
        refresh_token: "oc_refresh_new",
        expires_in: 3600,
      });
    }) as unknown as typeof fetch;

    const [a, b] = await Promise.all([currentOpenCodeGoSigning(), currentOpenCodeGoSigning()]);
    expect(refreshCalls).toBe(1);
    expect(a.bearerToken).toBe("oc_access_new");
    expect(b.bearerToken).toBe("oc_access_new");

    const stored = await loadFor("opencode-go");
    expect(isOpenCodeGoOAuthCredential(stored)).toBe(true);
    if (isOpenCodeGoOAuthCredential(stored)) {
      expect(stored.refreshToken).toBe("oc_refresh_new");
      expect(stored.accountEmail).toBe("user@example.com");
      expect(stored.orgName).toBe("Acme");
    }
  });

  it("re-reads disk inside the lock and reuses tokens rotated by another process without calling refresh", async () => {
    const stalePrior: OpenCodeGoTokens = {
      accessToken: "oc_access_v1",
      refreshToken: "oc_refresh_v1",
      expiresAt: Date.now() - 10_000,
    };
    const alreadyRotated: OpenCodeGoTokens = {
      accessToken: "oc_access_v2",
      refreshToken: "oc_refresh_v2",
      expiresAt: Date.now() + 3_600_000,
    };
    await saveFor("opencode-go", alreadyRotated);

    let refreshCalls = 0;
    globalThis.fetch = mock(async () => {
      refreshCalls += 1;
      return jsonResponse({ error: "invalid_grant" }, 400);
    }) as unknown as typeof fetch;

    const result = await forceRefreshTokens(stalePrior);
    expect(refreshCalls).toBe(0);
    expect(result.accessToken).toBe("oc_access_v2");
    expect(result.refreshToken).toBe("oc_refresh_v2");
  });

  it("surfaces a session-expired error prompting /login on HTTP 400 invalid_grant", async () => {
    const expiring: OpenCodeGoTokens = {
      accessToken: "oc_access_dead",
      refreshToken: "oc_refresh_dead",
      expiresAt: Date.now() - 1_000,
    };
    await saveFor("opencode-go", expiring);

    globalThis.fetch = mock(async () =>
      jsonResponse({ error: "invalid_grant", error_description: "Refresh token revoked" }, 400),
    ) as unknown as typeof fetch;

    await expect(forceRefreshTokens(expiring)).rejects.toThrow(/session expired.*\/login/i);
  });
});

describe("RFC 7009 logout revocation", () => {
  it("revokes the refresh token and clears stored credentials on logout", async () => {
    await saveFor("opencode-go", {
      accessToken: "oc_access_logout",
      refreshToken: "oc_refresh_logout",
      expiresAt: Date.now() + 3_600_000,
    });

    const revokeBodies: unknown[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/console/auth/oauth/revoke")) {
        revokeBodies.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    await runLogout("opencode-go");
    expect(revokeBodies).toEqual([
      {
        token: "oc_refresh_logout",
        token_type_hint: "refresh_token",
        client_id: "otherside",
      },
    ]);
    expect(await loadFor("opencode-go")).toBeNull();
  });

  it("still clears stored credentials if the revoke endpoint is unreachable", async () => {
    await saveFor("opencode-go", {
      accessToken: "oc_access_offline",
      refreshToken: "oc_refresh_offline",
      expiresAt: Date.now() + 3_600_000,
    });
    globalThis.fetch = mock(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    await logoutOpenCodeGo();
    expect(await loadFor("opencode-go")).toBeNull();
  });
});

describe("API key lane and extra sign-ins", () => {
  it("validates API key against /inference/go/v1/usage and saves on 200", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toContain("/inference/go/v1/usage");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oc_sk_placeholder_0000");
      return jsonResponse({ usage: {} }, 200);
    }) as unknown as typeof fetch;

    await opencodeGoApiKeyForm.save?.({ apiKey: "  oc_sk_placeholder_0000  " });
    const stored = await loadFor("opencode-go");
    expect(isOpenCodeGoApiKeyCredential(stored)).toBe(true);
    if (isOpenCodeGoApiKeyCredential(stored)) {
      expect(stored.apiKey).toBe("oc_sk_placeholder_0000");
    }
  });

  it("rejects invalid (401) and non-Go (403) API keys without saving", async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({ error: "unauthorized" }, 401),
    ) as unknown as typeof fetch;
    await expect(opencodeGoApiKeyForm.save?.({ apiKey: "oc_sk_bad_key" })).rejects.toThrow(
      /HTTP 401/i,
    );
    expect(await loadFor("opencode-go")).toBeNull();

    globalThis.fetch = mock(async () =>
      jsonResponse({ name: "EntitlementError" }, 403),
    ) as unknown as typeof fetch;
    await expect(opencodeGoApiKeyForm.save?.({ apiKey: "oc_sk_no_sub" })).rejects.toThrow(
      NO_GO_SUBSCRIPTION_MESSAGE,
    );
    expect(await loadFor("opencode-go")).toBeNull();
  });

  it("supports OTHERSIDE_OPENCODE_GO_API_KEY and OPENCODE_API_KEY env fallbacks", async () => {
    process.env.OPENCODE_API_KEY = "oc_sk_vendor_env";
    expect(envApiKey()).toBe("oc_sk_vendor_env");
    expect((await Auth.load())?.kind).toBe("api_key");
    expect((await currentOpenCodeGoSigning()).bearerToken).toBe("oc_sk_vendor_env");

    process.env.OTHERSIDE_OPENCODE_GO_API_KEY = "oc_sk_canonical_env";
    expect(envApiKey()).toBe("oc_sk_canonical_env");
    expect((await currentOpenCodeGoSigning()).bearerToken).toBe("oc_sk_canonical_env");
  });

  it("supports adding and listing extra API key sign-ins", async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({ usage: {} }, 200),
    ) as unknown as typeof fetch;
    await saveFor("opencode-go", { apiKey: "oc_sk_primary_1111" });

    const support = openCodeGoExtraSignIns();
    const flow = support.open({ kind: "add", label: "Work Go" });
    const form = flow.forms.find((f) => f.method === "api_key");
    expect(form).toBeDefined();
    await form?.save?.({ apiKey: "oc_sk_secondary_2222" });

    const listed = support.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.label).toBe("Work Go");
    expect(listed[0]?.identity).toBe("key ending 2222");
  });
});
