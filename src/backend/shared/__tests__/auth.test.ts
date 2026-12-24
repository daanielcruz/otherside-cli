import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearAuth, forceRefreshAuth, saveAuth } from "@/backend/shared/auth.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const PROJECT_ROOT = join(import.meta.dir, "../../../..");
const AUTH_MODULE = join(PROJECT_ROOT, "src/backend/shared/auth.ts");
const homes: string[] = [];
const servers: Bun.Server<unknown>[] = [];
const originalFetch = globalThis.fetch;
const originalRemoteHome = process.env.OTHERSIDE_REMOTE_HOME;

interface ChildResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

function createHome(auth: {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}): string {
  const home = mkdtempSync(join(tmpdir(), "otherside-auth-test-"));
  homes.push(home);
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "auth.json"),
    JSON.stringify({
      access_token: auth.accessToken,
      refresh_token: auth.refreshToken,
      expires_at: auth.expiresAt,
    }),
  );
  return home;
}

async function runInChild(home: string, backendUrl: string, body: string): Promise<unknown> {
  const script = `
    const auth = await import(${JSON.stringify(AUTH_MODULE)});
    const result = await (async () => { ${body} })();
    process.stdout.write(JSON.stringify(result));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      OTHERSIDE_REMOTE_HOME: home,
      OTHERSIDE_CORTEX_URL: backendUrl,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  return JSON.parse(stdout);
}

async function runLoadFreshAuth(home: string, backendUrl: string): Promise<ChildResult> {
  return (await runInChild(home, backendUrl, "return await auth.loadFreshAuth();")) as ChildResult;
}

function readStoredAuth(home: string): {
  access_token: string;
  refresh_token: string;
} {
  return JSON.parse(readFileSync(join(home, "auth.json"), "utf8")) as {
    access_token: string;
    refresh_token: string;
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRemoteHome === undefined) delete process.env.OTHERSIDE_REMOTE_HOME;
  else process.env.OTHERSIDE_REMOTE_HOME = originalRemoteHome;
  for (const server of servers.splice(0)) server.stop(true);
  for (const home of homes.splice(0)) removeScratch(home);
});

describe("shared remote authentication", () => {
  test("device-code sign-in refuses another account before storing and revokes the new credential", async () => {
    const { mock } = await import("bun:test");
    const childProcess = { ...(await import("node:child_process")) };
    mock.module("node:child_process", () => ({
      ...childProcess,
      spawn: () => ({ unref() {} }),
    }));
    const { oauthLogin } = await import("@/backend/shared/oauth.ts");
    const token = (sub: string) =>
      `header.${Buffer.from(JSON.stringify({ sub, email: `${sub}@example.test`, scp: "device" })).toString("base64url")}.signature`;
    const owner = {
      accessToken: token("account-a"),
      refreshToken: "owner-refresh",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    const home = createHome(owner);
    process.env.OTHERSIDE_REMOTE_HOME = home;
    const revoked: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        const data = path.endsWith("/code")
          ? {
              device_code: "code",
              user_code: "123456",
              verification_uri: "http://localhost",
              expires_in: 10,
            }
          : { access_token: token("account-b"), refresh_token: "new-refresh", expires_in: 3600 };
        if (path.endsWith("/revoke"))
          revoked.push(new Headers(init?.headers).get("Authorization") ?? "");
        return Response.json({ status: "success", data, request_id: "test" });
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      await expect(oauthLogin()).rejects.toThrow(
        "This CLI belongs to account-a@example.test. Sign out of this machine first to use another account.",
      );
      expect(readStoredAuth(home).access_token).toBe(owner.accessToken);
      expect(revoked).toEqual([`Bearer ${token("account-b")}`]);
    } finally {
      mock.module("node:child_process", () => childProcess);
    }
  });

  test("serializes refresh-token rotation across CLI processes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const home = createHome({
      accessToken: "access-old",
      refreshToken: "refresh-old",
      expiresAt: now - 1,
    });
    let refreshRequests = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(new URL(request.url).pathname).toBe("/v1/auth/refresh");
        refreshRequests += 1;
        await Bun.sleep(100);
        return Response.json({
          status: "success",
          data: {
            access_token: "access-new",
            refresh_token: "refresh-new",
            expires_in: 3600,
          },
          request_id: `request-${refreshRequests}`,
        });
      },
    });
    servers.push(server);
    const backendUrl = `http://127.0.0.1:${server.port}`;

    const results = await Promise.all([
      runLoadFreshAuth(home, backendUrl),
      runLoadFreshAuth(home, backendUrl),
    ]);

    expect(refreshRequests).toBe(1);
    expect(results).toEqual([
      { accessToken: "access-new", refreshToken: "refresh-new", expiresAt: expect.any(Number) },
      { accessToken: "access-new", refreshToken: "refresh-new", expiresAt: expect.any(Number) },
    ]);
    expect(readStoredAuth(home)).toMatchObject({
      access_token: "access-new",
      refresh_token: "refresh-new",
    });
  });

  test("adopts a token already refreshed by another process", async () => {
    const home = createHome({
      accessToken: "access-old",
      refreshToken: "refresh-old",
      expiresAt: 0,
    });
    process.env.OTHERSIDE_REMOTE_HOME = home;
    saveAuth({
      accessToken: "access-current",
      refreshToken: "refresh-current",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    let refreshRequests = 0;
    globalThis.fetch = Object.assign(
      async () => {
        refreshRequests += 1;
        throw new Error("unexpected refresh request");
      },
      { preconnect: originalFetch.preconnect },
    );

    const auth = await forceRefreshAuth("access-old");

    expect(refreshRequests).toBe(0);
    expect(auth).toMatchObject({
      accessToken: "access-current",
      refreshToken: "refresh-current",
    });
  });

  test("a rate-limited refresh keeps the sign-in; an invalid one ends it", async () => {
    for (const [status, code, rejected] of [
      [429, "rate_limited", false],
      [401, "unauthorized", true],
    ] as const) {
      const home = createHome({
        accessToken: "access-old",
        refreshToken: "refresh-old",
        expiresAt: 0,
      });
      const server = Bun.serve({
        port: 0,
        fetch: () =>
          Response.json(
            { status: "error", error_code: code, message: code, request_id: `request-${code}` },
            { status },
          ),
      });
      servers.push(server);

      const result = await runInChild(
        home,
        `http://127.0.0.1:${server.port}`,
        "await auth.loadFreshAuth(); return auth.isRefreshRejected();",
      );

      expect(result).toBe(rejected);
      expect(readStoredAuth(home).refresh_token).toBe("refresh-old");
    }
  });

  test("an ended sign-in is not presented to the broker again", async () => {
    const home = createHome({
      accessToken: "access-old",
      refreshToken: "refresh-old",
      expiresAt: 0,
    });
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        requests += 1;
        return Response.json(
          {
            status: "error",
            error_code: "unauthorized",
            message: "unauthorized",
            request_id: "request-ended",
          },
          { status: 401 },
        );
      },
    });
    servers.push(server);

    const result = await runInChild(
      home,
      `http://127.0.0.1:${server.port}`,
      `await auth.loadFreshAuth();
       const again = await auth.forceRefreshAuth();
       const third = await auth.loadFreshAuth();
       return [again, third, auth.isRefreshRejected()];`,
    );

    expect(result).toEqual([null, null, true]);
    expect(requests).toBe(1);
  });

  test("clearAuth drops credentials without touching linked-device state", () => {
    const home = createHome({
      accessToken: "access-current",
      refreshToken: "refresh-current",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    process.env.OTHERSIDE_REMOTE_HOME = home;
    const peerPath = join(home, "peers", "app-device.json");
    mkdirSync(join(home, "peers"), { recursive: true });
    writeFileSync(peerPath, "linked-device-state");
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({
          status: "success",
          data: { ok: true },
          request_id: "request-logout",
        }),
      { preconnect: originalFetch.preconnect },
    );

    clearAuth();

    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("");
    expect(readFileSync(peerPath, "utf8")).toBe("linked-device-state");
  });
});
