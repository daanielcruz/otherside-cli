import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  CortexApiError,
  cortexFetch,
  cortexUrl,
  DEFAULT_CORTEX_TIMEOUT_MS,
  parseRetryAfterMs,
} from "@/backend/shared/cortex.ts";
import { EVENT_UPLOAD_TIMEOUT_MS, postSessionEvent } from "@/backend/shared/session-crypto.ts";

const DEFAULT_URL = "https://api.othersidecli.com";

describe("cortexUrl override allowlist", () => {
  afterEach(() => {
    delete process.env.OTHERSIDE_CORTEX_URL;
    delete process.env.OTHERSIDE_BACKEND_URL;
  });

  test("default", () => {
    expect(cortexUrl()).toBe(DEFAULT_URL);
  });

  test("staging othersidecli.com is allowed", () => {
    process.env.OTHERSIDE_CORTEX_URL = "https://staging.othersidecli.com";
    expect(cortexUrl()).toBe("https://staging.othersidecli.com");
  });

  test("localhost http is allowed", () => {
    process.env.OTHERSIDE_CORTEX_URL = "http://localhost:8787";
    expect(cortexUrl()).toBe("http://localhost:8787");
  });

  test("arbitrary host is rejected", () => {
    process.env.OTHERSIDE_CORTEX_URL = "https://evil.example.com";
    expect(cortexUrl()).toBe(DEFAULT_URL);
  });
});

describe("cortexFetch", () => {
  test("combines the caller abort signal with the default 20s timeout", async () => {
    const originalFetch = globalThis.fetch;
    const realSetTimeout = globalThis.setTimeout;
    const scheduledMs: number[] = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: Parameters<typeof setTimeout>[0],
      ms?: number,
    ) => {
      if (typeof ms === "number") scheduledMs.push(ms);
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    const controller = new AbortController();
    let receivedSignal: AbortSignal | null | undefined;
    let requests = 0;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      requests += 1;
      receivedSignal = init?.signal;
      return Response.json({ status: "success", data: { ok: true }, request_id: "req-1" });
    }) as unknown as typeof fetch;

    try {
      await cortexFetch("/health", { signal: controller.signal });
      expect(requests).toBe(1);
      expect(scheduledMs).toContain(DEFAULT_CORTEX_TIMEOUT_MS);
      expect(DEFAULT_CORTEX_TIMEOUT_MS).toBe(20_000);
      expect(receivedSignal).toBeDefined();
      expect(receivedSignal?.aborted).toBe(false);
      controller.abort("cancelled");
      expect(receivedSignal?.aborted).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("aborts a stalled request after its timeout limit", async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      requests += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }) as unknown as typeof fetch;

    try {
      let caught: unknown;
      try {
        await cortexFetch("/slow", { timeoutMs: 25 });
      } catch (err) {
        caught = err;
      }
      expect(requests).toBe(1);
      expect(caught).toBeInstanceOf(DOMException);
      expect((caught as DOMException).name).toBe("TimeoutError");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("uses the 60s timeout for session event uploads", async () => {
    const originalFetch = globalThis.fetch;
    const realSetTimeout = globalThis.setTimeout;
    const scheduledMs: number[] = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: Parameters<typeof setTimeout>[0],
      ms?: number,
    ) => {
      if (typeof ms === "number") scheduledMs.push(ms);
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout);
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return Response.json({ status: "success", data: { inserted: 1 }, request_id: "req-2" });
    }) as unknown as typeof fetch;

    try {
      const response = await postSessionEvent("token", {
        session_id: "11111111-1111-4111-8111-111111111111",
        sender_device_id: "22222222-2222-4222-8222-222222222222",
        type: "user_message",
        payload: { v: 1, c: 1, n: "n", ct: "ct" },
        counter: 1,
      });
      expect(response.ok).toBe(true);
      expect(requests).toBe(1);
      expect(EVENT_UPLOAD_TIMEOUT_MS).toBe(60_000);
      expect(scheduledMs).toContain(60_000);
    } finally {
      timeoutSpy.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });

  test("captures Retry-After on CortexApiError for 429 answers", async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return Response.json(
        { status: "error", error_code: "rate_limited", message: "slow down", request_id: "req-3" },
        { status: 429, headers: { "retry-after": "17" } },
      );
    }) as unknown as typeof fetch;

    try {
      let caught: unknown;
      try {
        await cortexFetch("/v1/sessions");
      } catch (err) {
        caught = err;
      }
      expect(requests).toBe(1);
      expect(caught).toBeInstanceOf(CortexApiError);
      expect((caught as CortexApiError).httpStatus).toBe(429);
      expect((caught as CortexApiError).retryAfterMs).toBe(17_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("parses numeric and HTTP-date Retry-After headers", () => {
    const now = Date.UTC(2026, 9, 21, 7, 28, 0);
    expect(parseRetryAfterMs("12", now)).toBe(12_000);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfterMs("invalid", now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });
});
