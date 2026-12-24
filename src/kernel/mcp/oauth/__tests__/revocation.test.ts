import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { signOutOAuth } from "../revocation.ts";
import { loadOAuthRecord, type OAuthDiscoveryState, patchOAuthRecord } from "../token-store.ts";

const SERVER = "fixture";
const SERVER_URL = "https://resource.example/mcp";
const REVOCATION_ENDPOINT = "https://auth.example/revoke";

let isolatedEnv: IsolatedTestEnv | undefined;
let root: string;
const restoreMocks: (() => void)[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-oauth-revocation-"));
  isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
});

afterEach(() => {
  for (const restore of restoreMocks.splice(0).reverse()) restore();
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(root);
});

async function storeSignIn(discovery: Partial<OAuthDiscoveryState> = {}): Promise<void> {
  await patchOAuthRecord(
    SERVER,
    {
      client: { clientId: "fixture-client", clientSecret: "fixture-secret" },
      token: {
        accessToken: "fixture-access",
        refreshToken: "fixture-refresh",
        tokenType: "Bearer",
        obtainedAt: 1,
      },
      discovery: {
        authorizationEndpoint: "https://auth.example/authorize",
        tokenEndpoint: "https://auth.example/token",
        resource: SERVER_URL,
        ...discovery,
      },
    },
    SERVER_URL,
  );
}

/** The revocation requests sent, each answered with `status`, or failing when it is null. */
function revocationServer(status: number | null): { url: string; body: URLSearchParams }[] {
  const sent: { url: string; body: URLSearchParams }[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    sent.push({ url: String(input), body: new URLSearchParams(String(init?.body)) });
    if (status === null) throw new Error("connection refused");
    return new Response(null, { status });
  }) as typeof fetch);
  restoreMocks.push(() => fetchSpy.mockRestore());
  return sent;
}

describe("signing out", () => {
  test("revokes the refresh token, then the access token, then forgets the sign-in", async () => {
    await storeSignIn({ revocationEndpoint: REVOCATION_ENDPOINT });
    const sent = revocationServer(200);

    expect(await signOutOAuth(SERVER, SERVER_URL)).toBe("revoked");

    expect(sent.map(({ url }) => url)).toEqual([REVOCATION_ENDPOINT, REVOCATION_ENDPOINT]);
    expect(sent.map(({ body }) => Object.fromEntries(body))).toEqual([
      {
        token: "fixture-refresh",
        token_type_hint: "refresh_token",
        client_id: "fixture-client",
        client_secret: "fixture-secret",
      },
      {
        token: "fixture-access",
        token_type_hint: "access_token",
        client_id: "fixture-client",
        client_secret: "fixture-secret",
      },
    ]);
    expect(loadOAuthRecord(SERVER, SERVER_URL)).toEqual({});
  });

  test("without a revocation endpoint, only forgets the sign-in here", async () => {
    await storeSignIn();
    const sent = revocationServer(200);

    expect(await signOutOAuth(SERVER, SERVER_URL)).toBe("local");

    expect(sent).toHaveLength(0);
    expect(loadOAuthRecord(SERVER, SERVER_URL)).toEqual({});
  });

  test.each([
    ["refuses", 503],
    ["cannot be reached", null],
  ])("when the server %s, the sign-in is still forgotten here", async (_label, status) => {
    await storeSignIn({ revocationEndpoint: REVOCATION_ENDPOINT });
    revocationServer(status);

    expect(await signOutOAuth(SERVER, SERVER_URL)).toBe("revocation-failed");

    expect(loadOAuthRecord(SERVER, SERVER_URL)).toEqual({});
  });

  test("tokens are never sent to a plaintext remote revocation endpoint", async () => {
    await storeSignIn({ revocationEndpoint: "http://auth.example/revoke" });
    const sent = revocationServer(200);

    expect(await signOutOAuth(SERVER, SERVER_URL)).toBe("revocation-failed");

    expect(sent).toHaveLength(0);
    expect(loadOAuthRecord(SERVER, SERVER_URL)).toEqual({});
  });
});
