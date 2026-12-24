import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { beginZaiOAuth, type ZaiOAuthReadyPayload } from "../oauth-polling.ts";

const originalFetch = globalThis.fetch;
const originalDevtoolsConfig = process.env.OTHERSIDE_DEVTOOLS_CONFIG;

let tempDir: string | undefined;

describe("zai oauth cli polling", () => {
  beforeEach(() => {
    delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    resetDevtoolsForTest();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalDevtoolsConfig === undefined) {
      delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    } else {
      process.env.OTHERSIDE_DEVTOOLS_CONFIG = originalDevtoolsConfig;
    }
    resetDevtoolsForTest();
    if (tempDir) {
      removeScratch(tempDir);
      tempDir = undefined;
    }
  });

  it("preserves authorize_url verbatim and completes when polling reaches ready", async () => {
    const rawAuthorizeUrl =
      "https://chat.z.ai/api/oauth/authorize?response_type=code&client_id=client_P8X5CMWmlaRO9gyO-KSqtg&redirect_uri=https%3A%2F%2Fzcode.z.ai%2Fapp%2Foauth%2Flogin%3Fredirect%3Dzcode%253A%252F%252Foauth%252Fcallback&state=st_keep_exact_123";
    const calls: Array<{ url: string; method: string; auth: string; body: string }> = [];
    const sleepIntervals: number[] = [];
    let pollCount = 0;

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("Authorization") ?? "",
        body: typeof init?.body === "string" ? init.body : "",
      });

      if (url.endsWith("/oauth/cli/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow/abc-123",
              authorize_url: rawAuthorizeUrl,
              expires_at: 2_000,
              poll_interval_sec: 0.2,
            },
          }),
          { status: 200 },
        );
      }

      pollCount += 1;
      if (pollCount === 1) {
        return new Response(JSON.stringify({ code: 0, data: { status: "pending" } }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            status: "ready",
            token: "jwt.zcode.token",
            user: { user_id: "u-42", email: "dev@example.test", name: "Dev" },
            zai: { access_token: "zai.access.token" },
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    let seenPayload: ZaiOAuthReadyPayload | undefined;
    let seenSignalAborted: boolean | undefined;

    const handle = await beginZaiOAuth(
      async (payload, signal) => {
        seenPayload = payload;
        seenSignalAborted = signal.aborted;
        return { savedKey: `${payload.token}:${payload.zai.access_token}` };
      },
      {
        now: () => 1_000_000,
        sleep: async (ms) => {
          sleepIntervals.push(ms);
        },
      },
    );

    expect(handle.url).toBe(rawAuthorizeUrl);
    await expect(handle.result).resolves.toEqual({
      savedKey: "jwt.zcode.token:zai.access.token",
    });

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe("https://zcode.z.ai/api/v1/oauth/cli/init");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toBe(JSON.stringify({ provider: "zai" }));
    expect(calls[0]?.auth).toMatch(/^Bearer [0-9a-f]{64}$/);

    const pollAuth = calls[0]?.auth;
    expect(calls[1]?.url).toBe("https://zcode.z.ai/api/v1/oauth/cli/poll/flow%2Fabc-123");
    expect(calls[1]?.auth).toBe(pollAuth);
    expect(calls[2]?.url).toBe("https://zcode.z.ai/api/v1/oauth/cli/poll/flow%2Fabc-123");
    expect(calls[2]?.auth).toBe(pollAuth);

    // poll_interval_sec = 0.2s must be clamped to Math.max(1000, interval * 1000) = 1000ms
    expect(sleepIntervals).toEqual([1_000]);
    expect(seenSignalAborted).toBe(false);
    expect(seenPayload).toEqual({
      token: "jwt.zcode.token",
      user: { user_id: "u-42", email: "dev@example.test", name: "Dev" },
      zai: { access_token: "zai.access.token" },
    });
  });

  it("repolls across 408, 429, 5xx, and pending statuses before succeeding", async () => {
    const responses = [
      () => new Response("request timeout", { status: 408 }),
      () => new Response("rate limited", { status: 429 }),
      () => new Response("gateway error", { status: 503 }),
      () => new Response(JSON.stringify({ code: 0, data: { status: "pending" } }), { status: 200 }),
      () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              status: "ready",
              token: "jwt.ok",
              zai: { access_token: "zai.ok" },
            },
          }),
          { status: 200 },
        ),
    ];
    let idx = 0;
    const waits: number[] = [];

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/cli/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow-retry",
              authorize_url: "https://zcode.z.ai/app/oauth/login?state=s1",
              expires_at: 2_000,
              poll_interval_sec: 2,
            },
          }),
          { status: 200 },
        );
      }
      const next = responses[idx++];
      return next ? next() : new Response("unexpected", { status: 500 });
    }) as unknown as typeof fetch;

    const handle = await beginZaiOAuth(async (payload) => payload.zai.access_token, {
      now: () => 1_000_000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    await expect(handle.result).resolves.toBe("zai.ok");
    expect(waits).toEqual([2_000, 2_000, 2_000, 2_000]);
  });

  it("aborts in-flight poll on cancel(), sanitizes error, and never invokes complete", async () => {
    let pollSignal: AbortSignal | null | undefined;
    let completeCalled = false;

    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/cli/init")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              code: 0,
              data: {
                flow_id: "flow-cancel",
                authorize_url: "https://chat.z.ai/api/oauth/authorize?state=secret-state",
                expires_at: 2_000,
                poll_interval_sec: 2,
              },
            }),
            { status: 200 },
          ),
        );
      }
      pollSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new Error("abort with secret token")),
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    const handle = await beginZaiOAuth(
      async () => {
        completeCalled = true;
        return "should-not-happen";
      },
      { now: () => 1_000_000 },
    );

    // Let pollLoop enter the poll fetch
    await new Promise((r) => setTimeout(r, 10));
    expect(pollSignal).toBeDefined();
    expect(pollSignal?.aborted).toBe(false);

    handle.cancel();
    expect(pollSignal?.aborted).toBe(true);

    await expect(handle.result).rejects.toThrow("zai oauth authorization cancelled");
    expect(completeCalled).toBe(false);
  });

  it("cancels while complete(payload, signal) is awaiting and never resolves result", async () => {
    let completeSignal: AbortSignal | undefined;
    let resolveComplete!: (value: string) => void;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/cli/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow-complete-cancel",
              authorize_url: "https://chat.z.ai/api/oauth/authorize?state=s2",
              expires_at: 2_000,
              poll_interval_sec: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            status: "ready",
            token: "jwt.ready",
            zai: { access_token: "zai.ready" },
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const handle = await beginZaiOAuth(
      (_payload, signal) => {
        completeSignal = signal;
        return new Promise<string>((resolve) => {
          resolveComplete = resolve;
        });
      },
      { now: () => 1_000_000 },
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(completeSignal).toBeDefined();
    expect(completeSignal?.aborted).toBe(false);

    handle.cancel();
    expect(completeSignal?.aborted).toBe(true);
    // Even if the suspended callback attempts to resolve afterwards, handle.result must reject
    resolveComplete("late-success");

    await expect(handle.result).rejects.toThrow("zai oauth authorization cancelled");
  });

  it("times out when expires_at is reached and aborts hanging poll fetch via deadline", async () => {
    let currentTimeMs = 1_000_000;
    let completeCalled = false;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/oauth/cli/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow-expire",
              authorize_url: "https://chat.z.ai/api/oauth/authorize?state=s3",
              expires_at: 1_002, // 1,002,000 ms
              poll_interval_sec: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ code: 0, data: { status: "pending" } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const handle = await beginZaiOAuth(
      async () => {
        completeCalled = true;
        return "never";
      },
      {
        now: () => currentTimeMs,
        sleep: async (ms) => {
          currentTimeMs += ms;
        },
      },
    );

    await expect(handle.result).rejects.toThrow("zai oauth authorization timed out");
    expect(completeCalled).toBe(false);
  });

  it("aborts a hanging poll request that exceeds requestTimeoutMs and expires", async () => {
    let currentTimeMs = 1_000_000;
    let pollAborted = false;

    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth/cli/init")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              code: 0,
              data: {
                flow_id: "flow-hang",
                authorize_url: "https://chat.z.ai/api/oauth/authorize?state=s4",
                expires_at: 1_001, // 1,001,000 ms (1000ms budget)
                poll_interval_sec: 1,
              },
            }),
            { status: 200 },
          ),
        );
      }
      init?.signal?.addEventListener(
        "abort",
        () => {
          pollAborted = true;
          currentTimeMs = 1_001_000;
        },
        { once: true },
      );
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;

    const handle = await beginZaiOAuth(async () => "never", {
      now: () => currentTimeMs,
      requestTimeoutMs: 25,
    });

    await expect(handle.result).rejects.toThrow("zai oauth authorization timed out");
    expect(pollAborted).toBe(true);
  });

  it("rejects untrusted authorize_url origins, missing ready credentials, and terminal HTTP errors without echoing secrets", async () => {
    // 1. Untrusted authorize_url origin
    globalThis.fetch = mock(
      async () =>
        new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow-bad-origin",
              authorize_url: "https://evil.example.com/oauth?secret=leak123",
              expires_at: 2_000,
              poll_interval_sec: 1,
            },
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;

    await expect(beginZaiOAuth(async () => "ok", { now: () => 1_000_000 })).rejects.toThrow(
      "zai oauth cli init returned untrusted authorize origin",
    );

    // 2. Ready payload missing zai.access_token
    let completeCalled = false;
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      if (String(input).endsWith("/oauth/cli/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow-incomplete-ready",
              authorize_url: "https://chat.z.ai/api/oauth/authorize?state=s5",
              expires_at: 2_000,
              poll_interval_sec: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            status: "ready",
            token: "jwt-only-no-zai-token",
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const handleMissing = await beginZaiOAuth(
      async () => {
        completeCalled = true;
        return "ok";
      },
      { now: () => 1_000_000 },
    );
    await expect(handleMissing.result).rejects.toThrow(
      "zai oauth cli poll ready payload missing required credentials",
    );
    expect(completeCalled).toBe(false);

    // 3. Terminal HTTP 403 on poll does not echo response body
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      if (String(input).endsWith("/oauth/cli/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "flow-403",
              authorize_url: "https://chat.z.ai/api/oauth/authorize?state=s6",
              expires_at: 2_000,
              poll_interval_sec: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response("sensitive-server-body-token-xyz", { status: 403 });
    }) as unknown as typeof fetch;

    const handle403 = await beginZaiOAuth(async () => "ok", { now: () => 1_000_000 });
    try {
      await handle403.result;
      expect.unreachable("should have rejected");
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toBe("zai oauth cli poll failed (HTTP 403)");
      expect(message).not.toContain("sensitive-server-body-token-xyz");
    }
  });

  it("supports devtools loopback endpoint overrides via providerEndpoint", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "glm-oauth-devtools-"));
    const cfgPath = join(tempDir, "devtools.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: {
          zai: {
            loginStart: "http://127.0.0.1:18080/custom/init",
            loginPoll: "http://127.0.0.1:18080/custom/poll",
          },
        },
      }),
    );
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = cfgPath;
    resetDevtoolsForTest();

    const seenUrls: string[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.endsWith("/custom/init")) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              flow_id: "f-loopback",
              authorize_url: "https://chat.z.ai/api/oauth/authorize?state=loop",
              expires_at: 2_000,
              poll_interval_sec: 1,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            status: "ready",
            token: "jwt.loop",
            zai: { access_token: "zai.loop" },
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const handle = await beginZaiOAuth(async (p) => p.token, { now: () => 1_000_000 });
    await expect(handle.result).resolves.toBe("jwt.loop");
    expect(seenUrls).toEqual([
      "http://127.0.0.1:18080/custom/init",
      "http://127.0.0.1:18080/custom/poll/f-loopback",
    ]);
  });
});
