import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { refreshWithLock } from "../oauth/credentials.ts";
import { loadOAuthToken, patchOAuthRecord } from "../oauth/token-store.ts";
import { PROTOCOL_VERSION } from "../protocol/constants.ts";
import { UnauthorizedError } from "../protocol/types.ts";
import { HttpTransport, setHttpTransportFetchForTests } from "../transport/http.ts";

const SERVER = "fixture";
const RESOURCE = "https://resource.example/mcp";
const CREDENTIALS_MODULE = fileURLToPath(new URL("../oauth/credentials.ts", import.meta.url));
let isolatedEnv: IsolatedTestEnv | undefined;
let root: string;
const cleanup: (() => void | Promise<void>)[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-oauth-refresh-"));
  isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
});

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(root);
});

/**
 * A token endpoint that rotates refresh tokens and accepts each one once, as a
 * single-use rotation server does. `stallFirst` keeps the first request waiting until
 * released and then fails it without spending its token.
 */
function rotatingTokenEndpoint(options: { delayMs?: number; stallFirst?: Promise<void> } = {}) {
  const spent = new Set<string>();
  const requests: string[] = [];
  let issued = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const refreshToken = new URLSearchParams(await request.text()).get("refresh_token") ?? "";
      requests.push(refreshToken);
      if (options.stallFirst && requests.length === 1) {
        await options.stallFirst;
        return new Response(null, { status: 503 });
      }
      if (options.delayMs) await Bun.sleep(options.delayMs);
      if (spent.has(refreshToken)) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      spent.add(refreshToken);
      issued += 1;
      return Response.json({
        access_token: `access-${issued}`,
        refresh_token: `rotated-${issued}`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    },
  });
  cleanup.push(() => server.stop(true));
  return { requests, tokenEndpoint: `http://127.0.0.1:${server.port}/token` };
}

async function storeExpiredToken(tokenEndpoint: string): Promise<void> {
  await patchOAuthRecord(
    SERVER,
    {
      client: { clientId: "fixture-client" },
      discovery: {
        authorizationEndpoint: "https://auth.example/authorize",
        tokenEndpoint,
        resource: RESOURCE,
      },
      token: {
        accessToken: "expired-access",
        refreshToken: "single-use-refresh",
        tokenType: "Bearer",
        obtainedAt: 1,
        expiresAt: 1,
      },
    },
    RESOURCE,
  );
}

/** Another otherside process sharing this store, refreshing the same sign-in. */
function refreshInAnotherProcess() {
  const script = `import { refreshWithLock } from ${JSON.stringify(CREDENTIALS_MODULE)};
process.stdout.write(JSON.stringify(await refreshWithLock(${JSON.stringify(SERVER)}, ${JSON.stringify(RESOURCE)})));`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, OTHERSIDE_CONFIG_DIR: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanup.push(async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  });
  return child;
}

describe("refresh across processes", () => {
  test("two processes sharing a store spend a rotating refresh token once", async () => {
    const endpoint = rotatingTokenEndpoint({ delayMs: 150 });
    await storeExpiredToken(endpoint.tokenEndpoint);

    const children = [refreshInAnotherProcess(), refreshInAnotherProcess()];
    const results = await Promise.all(
      children.map(async (child) => {
        const output = await new Response(child.stdout).text();
        expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
        return JSON.parse(output);
      }),
    );

    expect(endpoint.requests).toEqual(["single-use-refresh"]);
    expect(results).toEqual([
      { kind: "header", value: "Bearer access-1" },
      { kind: "header", value: "Bearer access-1" },
    ]);
    expect(loadOAuthToken(SERVER, RESOURCE)?.refreshToken).toBe("rotated-1");
  }, 20_000);

  test("a lease left by a process that stopped mid-refresh is taken over", async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const endpoint = rotatingTokenEndpoint({ stallFirst: hold });
    await storeExpiredToken(endpoint.tokenEndpoint);

    const stalled = refreshInAnotherProcess();
    for (let turn = 0; turn < 400 && endpoint.requests.length === 0; turn++) await Bun.sleep(10);
    expect(endpoint.requests).toEqual(["single-use-refresh"]);
    stalled.kill("SIGKILL");
    await stalled.exited;
    release();

    expect(await refreshWithLock(SERVER, RESOURCE)).toEqual({
      kind: "header",
      value: "Bearer access-1",
    });
  }, 20_000);
});

async function storeLiveToken(tokenEndpoint: string, accessToken = "rejected-but-unexpired") {
  await patchOAuthRecord(
    SERVER,
    {
      client: { clientId: "fixture-client" },
      discovery: {
        authorizationEndpoint: "https://auth.example/authorize",
        tokenEndpoint,
        resource: RESOURCE,
      },
      token: {
        accessToken,
        refreshToken: "single-use-refresh",
        tokenType: "Bearer",
        obtainedAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      },
    },
    RESOURCE,
  );
}

describe("refresh after a rejected token", () => {
  test("a token the server rejected is refreshed even before it expires", async () => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint);

    expect(await refreshWithLock(SERVER, RESOURCE, "Bearer rejected-but-unexpired")).toEqual({
      kind: "header",
      value: "Bearer access-1",
    });
    expect(endpoint.requests).toEqual(["single-use-refresh"]);
    expect(loadOAuthToken(SERVER, RESOURCE)?.refreshToken).toBe("rotated-1");
  });

  test("a rejected token another refresh already replaced is not refreshed again", async () => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint, "already-replaced");

    expect(await refreshWithLock(SERVER, RESOURCE, "Bearer rejected-but-unexpired")).toEqual({
      kind: "header",
      value: "Bearer already-replaced",
    });
    expect(endpoint.requests).toEqual([]);
  });

  test("an unexpired token nobody rejected is not refreshed", async () => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint);

    expect(await refreshWithLock(SERVER, RESOURCE)).toEqual({
      kind: "header",
      value: "Bearer rejected-but-unexpired",
    });
    expect(endpoint.requests).toEqual([]);
  });
});

/** An HTTP MCP server that accepts only `accepted` and answers anything else with `challenge`. */
function resourceServer(accepted: string, challenge: string | null): string[] {
  const presented: string[] = [];
  setHttpTransportFetchForTests(async (_input, init) => {
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    const body = JSON.parse(String(init?.body)) as { id?: unknown };
    presented.push(authorization);
    if (authorization !== accepted) {
      return new Response(null, {
        status: 401,
        headers: challenge ? { "WWW-Authenticate": challenge } : {},
      });
    }
    if (body.id === undefined) return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { protocolVersion: PROTOCOL_VERSION, serverInfo: { name: "fixture", version: "1" } },
    });
  });
  cleanup.push(() => setHttpTransportFetchForTests(null));
  return presented;
}

function connect() {
  return HttpTransport.create(SERVER, { type: "http", url: RESOURCE }).then((client) => {
    cleanup.push(() => client.close());
    return client;
  });
}

/**
 * An HTTP MCP server whose accepted token can change while a client is connected,
 * as when the token the client holds is revoked.
 */
function revocableResourceServer(initial: string) {
  const state = { accepted: initial, presented: [] as string[] };
  setHttpTransportFetchForTests(async (_input, init) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    const body = JSON.parse(String(init?.body)) as { id?: unknown };
    state.presented.push(authorization);
    if (authorization !== state.accepted) {
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
      });
    }
    if (body.id === undefined) return new Response(null, { status: 202 });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: "fixture", version: "1" },
        resources: [],
      },
    });
  });
  cleanup.push(() => setHttpTransportFetchForTests(null));
  return state;
}

describe("a 401 on a live token", () => {
  test("calls refused together all go on with the one renewed token", async () => {
    const endpoint = rotatingTokenEndpoint({ delayMs: 30 });
    await storeLiveToken(endpoint.tokenEndpoint, "live");
    const resource = revocableResourceServer("Bearer live");
    const client = await connect();
    resource.accepted = "Bearer access-1";
    resource.presented.length = 0;

    const lists = await Promise.all([
      client.listResources(),
      client.listResources(),
      client.listResources(),
    ]);

    expect(lists).toEqual([[], [], []]);
    expect(endpoint.requests).toEqual(["single-use-refresh"]);
    expect(resource.presented.filter((sent) => sent === "Bearer access-1")).toHaveLength(3);
  });

  test("a call refused after another call renewed the token retries without renewing again", async () => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint, "live");
    const resource = revocableResourceServer("Bearer live");
    const client = await connect();
    const late = HttpTransport.create(SERVER, { type: "http", url: RESOURCE });
    const other = await late;
    cleanup.push(() => other.close());
    resource.accepted = "Bearer access-1";

    expect(await client.listResources()).toEqual([]);
    expect(await other.listResources()).toEqual([]);
    expect(endpoint.requests).toEqual(["single-use-refresh"]);
  });

  test("an invalid_token challenge refreshes once and retries with the new token", async () => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint);
    const presented = resourceServer("Bearer access-1", 'Bearer error="invalid_token"');

    await connect();

    expect(endpoint.requests).toEqual(["single-use-refresh"]);
    expect(presented.slice(0, 2)).toEqual(["Bearer rejected-but-unexpired", "Bearer access-1"]);
  });

  test("a refreshed token rejected too ends in needs-auth after one retry", async () => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint);
    const presented = resourceServer("Bearer never-accepted", 'Bearer error="invalid_token"');

    await expect(connect()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(endpoint.requests).toHaveLength(1);
    expect(presented).toEqual(["Bearer rejected-but-unexpired", "Bearer access-1"]);
  });

  test.each([
    ["a scope problem", 'Bearer error="insufficient_scope", scope="files:write"'],
    ["another scheme", 'Basic realm="fixture"'],
    ["no challenge at all", null],
  ])("%s never forces a refresh", async (_label, challenge) => {
    const endpoint = rotatingTokenEndpoint();
    await storeLiveToken(endpoint.tokenEndpoint);
    const presented = resourceServer("Bearer access-1", challenge);

    await expect(connect()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(endpoint.requests).toEqual([]);
    expect(presented).toEqual(["Bearer rejected-but-unexpired"]);
  });
});
