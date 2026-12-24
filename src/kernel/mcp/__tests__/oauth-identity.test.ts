import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as browser from "@/kernel/std/browser.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { refreshWithLock, resolveAuthHeader, tokenBoundToServer } from "../oauth/credentials.ts";
import * as discovery from "../oauth/discovery.ts";
import { describeMcpError } from "../oauth/errors.ts";
import { startOAuthFlow } from "../oauth/flow.ts";
import {
  clearOAuthRecord,
  loadOAuthRecord,
  loadOAuthToken,
  mcpOAuthRecordKey,
  type OAuthRecord,
  type OAuthToken,
  patchOAuthRecord,
  recordsForServer,
  sameOAuthEndpoint,
  saveOAuthToken,
} from "../oauth/token-store.ts";

const SERVER = "shared";
const FIRST_URL = "https://example.test/mcp?tenant=first";
const SECOND_URL = "https://example.test/mcp?tenant=second";
const ENV_KEYS = ["HOME", "OTHERSIDE_CONFIG_DIR", "MCP_CLIENT_SECRET"] as const;
const originalEnvironment = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let root: string;
let credentialFile: string;
let restoreFetch: () => void;
const restoreMocks: (() => void)[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-oauth-identity-"));
  credentialFile = join(root, "credentials.json");
  process.env.HOME = root;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  delete process.env.MCP_CLIENT_SECRET;
  const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Unexpected network request in OAuth identity fixture"),
  );
  restoreFetch = () => fetchSpy.mockRestore();
});

afterEach(() => {
  for (const restore of restoreMocks.splice(0).reverse()) restore();
  restoreFetch();
  for (const [key, value] of originalEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeScratch(root);
});

function token(label: string, expired = false): OAuthToken {
  return {
    accessToken: `${label}-access`,
    refreshToken: `${label}-refresh`,
    tokenType: "Bearer",
    obtainedAt: 1,
    ...(expired ? { expiresAt: 1 } : {}),
  };
}

function record(label: string, resource: string, expired = false): OAuthRecord {
  return {
    token: token(label, expired),
    client: { clientId: `${label}-client`, clientSecret: `${label}-secret` },
    discovery: {
      authorizationEndpoint: `https://auth.example.test/${label}/authorize`,
      tokenEndpoint: `https://auth.example.test/${label}/token`,
      resource,
    },
  };
}

function storedRecords(): Record<string, unknown> {
  return JSON.parse(readFileSync(credentialFile, "utf8"));
}

describe("endpoint-bound MCP OAuth storage", () => {
  test("same-name endpoints keep independent client secrets and tokens", async () => {
    await patchOAuthRecord(SERVER, record("first", FIRST_URL), FIRST_URL);
    await patchOAuthRecord(SERVER, record("second", SECOND_URL), SECOND_URL);
    expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual(record("first", FIRST_URL));
    expect(loadOAuthRecord(SERVER, SECOND_URL)).toEqual(record("second", SECOND_URL));
    expect(loadOAuthRecord(SERVER)).toEqual({});
    await saveOAuthToken(SERVER, token("updated-first"), FIRST_URL);
    expect(loadOAuthToken(SERVER, FIRST_URL)).toEqual(token("updated-first"));
    expect(loadOAuthToken(SERVER, SECOND_URL)).toEqual(token("second"));
    expect(loadOAuthRecord(SERVER, FIRST_URL).client?.clientSecret).toBe("first-secret");
  });

  test("endpoint keys hash URLs and cannot collide with legacy keys or another name", async () => {
    const url = "https://fixture:fixture-password@example.test/mcp?token=fixture-query-secret";
    await saveOAuthToken("shared:child", token("endpoint"), url);
    await saveOAuthToken("endpoint:shared:child", token("legacy"));
    const keys = Object.keys(storedRecords());
    expect(keys).toContain("mcp:endpoint:shared:child");
    expect(keys.some((key) => /^mcp-endpoint:shared%3Achild:[a-f0-9]{64}$/.test(key))).toBe(true);
    expect(keys.join(" ")).not.toContain("fixture-password");
    expect(keys.join(" ")).not.toContain("fixture-query-secret");
    expect(loadOAuthToken("shared", url)).toBeNull();
  });

  test("fragments share one record without collapsing path or query identity", async () => {
    await saveOAuthToken(SERVER, token("first"), `${FIRST_URL}#one`);
    expect(loadOAuthToken(SERVER, `${FIRST_URL}#two`)).toEqual(token("first"));
    expect(sameOAuthEndpoint(`${FIRST_URL}#one`, `${FIRST_URL}#two`)).toBe(true);
    expect(sameOAuthEndpoint(FIRST_URL, SECOND_URL)).toBe(false);
    expect(sameOAuthEndpoint(FIRST_URL, "https://example.test/mcp/?tenant=first")).toBe(false);
    expect(sameOAuthEndpoint(FIRST_URL, "https://example.test/other?tenant=first")).toBe(false);
    await clearOAuthRecord(SERVER, `${FIRST_URL}#three`);
    expect(loadOAuthToken(SERVER, FIRST_URL)).toBeNull();
  });

  test("clearing one endpoint preserves another endpoint and unrelated credentials", async () => {
    writeFileSync(
      credentialFile,
      JSON.stringify({ unrelated: { credential: "fixture-unrelated" } }),
    );
    await patchOAuthRecord(SERVER, record("first", FIRST_URL), FIRST_URL);
    await patchOAuthRecord(SERVER, record("second", SECOND_URL), SECOND_URL);
    await clearOAuthRecord(SERVER, FIRST_URL);
    expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual({});
    expect(loadOAuthRecord(SERVER, SECOND_URL)).toEqual(record("second", SECOND_URL));
    expect(storedRecords().unrelated).toEqual({ credential: "fixture-unrelated" });
    // Windows does not retain POSIX owner/group permission bits.
    if (process.platform !== "win32") expect(statSync(credentialFile).mode & 0o777).toBe(0o600);
  });

  test("name-only compatibility operations leave endpoint records alone", async () => {
    await patchOAuthRecord(SERVER, record("endpoint", FIRST_URL), FIRST_URL);
    await saveOAuthToken(SERVER, token("legacy"));
    expect(loadOAuthToken(SERVER)).toEqual(token("legacy"));
    await clearOAuthRecord(SERVER);
    expect(loadOAuthRecord(SERVER)).toEqual({});
    expect(loadOAuthToken(SERVER, FIRST_URL)).toEqual(token("endpoint"));
  });

  test("matching legacy resources fall back and migrate on the next atomic patch", async () => {
    const legacy = record("legacy", `${FIRST_URL}#legacy`);
    await patchOAuthRecord(SERVER, legacy);
    expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual(legacy);
    expect(Object.keys(storedRecords())).toEqual([`mcp:${SERVER}`]);
    await saveOAuthToken(SERVER, token("migrated"), `${FIRST_URL}#current`);
    expect(loadOAuthRecord(SERVER)).toEqual({});
    expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual({ ...legacy, token: token("migrated") });
    expect(Object.keys(storedRecords())).toEqual([mcpOAuthRecordKey(SERVER, FIRST_URL)]);
  });

  test.each([
    SECOND_URL,
    "https://example.test/other?tenant=first",
    "https://example.test/mcp/?tenant=first",
    "https://example.test/mcp?tenant=first&extra=value",
  ])("does not reuse or erase legacy credentials for a different endpoint %s", async (url) => {
    const legacy = record("legacy", FIRST_URL);
    await patchOAuthRecord(SERVER, legacy);
    expect(loadOAuthRecord(SERVER, url)).toEqual({});
    await patchOAuthRecord(SERVER, { client: { clientId: "new-client" } }, url);
    expect(loadOAuthRecord(SERVER, url)).toEqual({ client: { clientId: "new-client" } });
    await clearOAuthRecord(SERVER, url);
    expect(loadOAuthRecord(SERVER)).toEqual(legacy);
  });

  test("unbound and flat legacy tokens never authenticate an endpoint", async () => {
    await patchOAuthRecord(SERVER, {
      client: { clientId: "legacy", clientSecret: "legacy-secret" },
    });
    expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual({});
    writeFileSync(credentialFile, JSON.stringify({ [`mcp:${SERVER}`]: token("flat") }));
    expect(loadOAuthToken(SERVER)).toEqual(token("flat"));
    expect(loadOAuthToken(SERVER, FIRST_URL)).toBeNull();
    expect(tokenBoundToServer(SERVER, FIRST_URL)).toBe(false);
    await clearOAuthRecord(SERVER, FIRST_URL);
    expect(loadOAuthToken(SERVER)).toEqual(token("flat"));
  });

  test("clearing an exact legacy resource prevents fallback resurrection", async () => {
    await patchOAuthRecord(SERVER, record("legacy", FIRST_URL));
    await patchOAuthRecord(SERVER, record("second", SECOND_URL), SECOND_URL);
    await clearOAuthRecord(SERVER, `${FIRST_URL}#current`);
    expect(loadOAuthRecord(SERVER)).toEqual({});
    expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual({});
    expect(loadOAuthToken(SERVER, SECOND_URL)).toEqual(token("second"));
  });

  test("corrupt storage is not overwritten and invalid endpoint errors hide the input", async () => {
    writeFileSync(credentialFile, "{broken");
    chmodSync(credentialFile, 0o600);
    await expect(saveOAuthToken(SERVER, token("new"), FIRST_URL)).rejects.toThrow(
      "Invalid MCP credential storage",
    );
    await expect(clearOAuthRecord(SERVER, FIRST_URL)).rejects.toThrow(
      "Invalid MCP credential storage",
    );
    expect(readFileSync(credentialFile, "utf8")).toBe("{broken");
    expect(() => loadOAuthRecord(SERVER, "fixture-private-invalid-url")).toThrow(
      "Invalid MCP OAuth endpoint",
    );
    expect(sameOAuthEndpoint("invalid", FIRST_URL)).toBe(false);
  });
});

describe("endpoint-bound MCP OAuth runtime", () => {
  test("resolves exact endpoint tokens and rejects same-origin legacy mismatches", async () => {
    await patchOAuthRecord(SERVER, record("legacy", FIRST_URL));
    expect(await resolveAuthHeader({ serverName: SERVER, serverUrl: SECOND_URL })).toEqual({
      kind: "none",
    });
    expect(await resolveAuthHeader({ serverName: SERVER, serverUrl: FIRST_URL })).toEqual({
      kind: "header",
      value: "Bearer legacy-access",
    });
    await saveOAuthToken(SERVER, token("second"), SECOND_URL);
    expect(tokenBoundToServer(SERVER, SECOND_URL)).toBe(true);
    expect(await resolveAuthHeader({ serverName: SERVER, serverUrl: SECOND_URL })).toEqual({
      kind: "header",
      value: "Bearer second-access",
    });
  });

  test("refresh locks and persisted tokens are independent for same-name endpoints", async () => {
    await patchOAuthRecord(SERVER, record("first", FIRST_URL, true), FIRST_URL);
    await patchOAuthRecord(SERVER, record("second", SECOND_URL, true), SECOND_URL);
    const requests: { endpoint: string; body: URLSearchParams }[] = [];
    const releases: (() => void)[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (...[endpoint, init]: Parameters<typeof fetch>) => {
          const body = new URLSearchParams(String(init?.body));
          requests.push({ endpoint: String(endpoint), body });
          await new Promise<void>((resolve) => releases.push(resolve));
          return Response.json({
            access_token: `renewed-${body.get("client_id")}`,
            token_type: "Bearer",
            expires_in: 3600,
          });
        },
        { preconnect() {} },
      ),
    );
    const first = resolveAuthHeader({ serverName: SERVER, serverUrl: FIRST_URL });
    const duplicate = refreshWithLock(SERVER, `${FIRST_URL}#duplicate`);
    const second = resolveAuthHeader({ serverName: SERVER, serverUrl: SECOND_URL });
    try {
      for (let turn = 0; turn < 10 && requests.length < 2; turn++) await Promise.resolve();
      expect(requests).toHaveLength(2);
      expect(requests.map(({ endpoint }) => endpoint)).toEqual([
        "https://auth.example.test/first/token",
        "https://auth.example.test/second/token",
      ]);
      expect(requests.map(({ body }) => body.get("client_secret"))).toEqual([
        "first-secret",
        "second-secret",
      ]);
      expect(requests.map(({ body }) => body.get("refresh_token"))).toEqual([
        "first-refresh",
        "second-refresh",
      ]);
      expect(requests.map(({ body }) => body.get("resource"))).toEqual([FIRST_URL, SECOND_URL]);
    } finally {
      for (const release of releases) release();
      await Promise.all([first, duplicate, second]);
    }
    expect(await first).toEqual({ kind: "header", value: "Bearer renewed-first-client" });
    expect(await duplicate).toEqual(await first);
    expect(await second).toEqual({ kind: "header", value: "Bearer renewed-second-client" });
    expect(loadOAuthToken(SERVER, FIRST_URL)?.accessToken).toBe("renewed-first-client");
    expect(loadOAuthToken(SERVER, SECOND_URL)?.accessToken).toBe("renewed-second-client");
    expect(loadOAuthToken(SERVER, FIRST_URL)?.refreshToken).toBe("first-refresh");
    expect(loadOAuthRecord(SERVER)).toEqual({});
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test("refresh migrates matching legacy state without creating another endpoint token", async () => {
    await patchOAuthRecord(SERVER, record("legacy", FIRST_URL, true));
    spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ access_token: "refreshed-access" }),
    );
    expect(await refreshWithLock(SERVER, FIRST_URL)).toEqual({
      kind: "header",
      value: "Bearer refreshed-access",
    });
    expect(loadOAuthRecord(SERVER)).toEqual({});
    expect(loadOAuthToken(SERVER, FIRST_URL)?.accessToken).toBe("refreshed-access");
    expect(loadOAuthToken(SERVER, SECOND_URL)).toBeNull();
  });

  test("name-only refresh remains compatible with legacy callers", async () => {
    await patchOAuthRecord(SERVER, record("legacy", FIRST_URL, true));
    spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ access_token: "legacy-refreshed" }),
    );
    expect(await refreshWithLock(SERVER)).toEqual({
      kind: "header",
      value: "Bearer legacy-refreshed",
    });
    expect(loadOAuthToken(SERVER)?.accessToken).toBe("legacy-refreshed");
  });

  test("OAuth flow uses only the selected endpoint's client, discovery, and saved token", async () => {
    await patchOAuthRecord(SERVER, record("first", FIRST_URL), FIRST_URL);
    await patchOAuthRecord(SERVER, record("second", SECOND_URL), SECOND_URL);
    const metadataSpy = spyOn(discovery, "discoverAuthServer").mockResolvedValue({
      issuer: "https://auth.example.test",
      authorizationEndpoint: "https://auth.example.test/current/authorize",
      tokenEndpoint: "https://auth.example.test/current/token",
    });
    const browserSpy = spyOn(browser, "openBrowser").mockResolvedValue();
    const serveSpy = spyOn(Bun, "serve").mockImplementation(
      () => ({ stop() {} }) as ReturnType<typeof Bun.serve>,
    );
    restoreMocks.push(
      () => metadataSpy.mockRestore(),
      () => browserSpy.mockRestore(),
      () => serveSpy.mockRestore(),
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ access_token: "flow-access" }),
    );
    const controller = new AbortController();
    try {
      const flow = await startOAuthFlow({
        serverName: SERVER,
        baseUrl: SECOND_URL,
        clientId: "second-client",
        callbackPort: 8123,
        abortSignal: controller.signal,
      });
      expect(loadOAuthRecord(SERVER, SECOND_URL).client?.clientSecret).toBe("second-secret");
      expect(loadOAuthRecord(SERVER, SECOND_URL).discovery?.resource).toBe(SECOND_URL);
      const state = new URL(flow.authUrl).searchParams.get("state") ?? "";
      flow.submitCallbackUrl(
        `http://127.0.0.1:8123/oauth/callback?code=fixture-code&state=${state}`,
      );
      expect((await flow.done).kind).toBe("saved");
      const request = new URLSearchParams(String(fetchSpy.mock.calls[0]?.[1]?.body));
      expect(request.get("client_secret")).toBe("second-secret");
      expect(request.get("resource")).toBe(SECOND_URL);
      expect(loadOAuthToken(SERVER, SECOND_URL)?.accessToken).toBe("flow-access");
      expect(loadOAuthRecord(SERVER, FIRST_URL)).toEqual(record("first", FIRST_URL));
      expect(loadOAuthRecord(SERVER)).toEqual({});
    } finally {
      controller.abort();
    }
  });

  test("authentication diagnostics scrub credentials from every endpoint owned by the name", async () => {
    await patchOAuthRecord(SERVER, record("first", FIRST_URL), FIRST_URL);
    await patchOAuthRecord(SERVER, record("second", SECOND_URL), SECOND_URL);
    await patchOAuthRecord(SERVER, record("legacy", "https://legacy.example.test/mcp"));
    await patchOAuthRecord(`${SERVER}:other`, record("unrelated", FIRST_URL), FIRST_URL);
    process.env.MCP_CLIENT_SECRET = "environment-secret";
    const message =
      "first-secret first-access first-refresh second-secret second-access second-refresh legacy-secret legacy-access legacy-refresh environment-secret unrelated-secret";
    expect(recordsForServer(SERVER)).toHaveLength(3);
    expect(describeMcpError(SERVER, new Error(message))).toBe(
      `${Array(10).fill("[REDACTED]").join(" ")} unrelated-secret`,
    );
  });
});
