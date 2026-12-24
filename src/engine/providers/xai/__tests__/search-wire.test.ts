import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "@/engine/providers/xai/config.ts";
import { xaiStream } from "@/engine/providers/xai/stream.ts";
import { translateRequestGrok, translateResponseGrok } from "@/engine/providers/xai/translate.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const originalFetch = globalThis.fetch;
let configDir: string;
let originalConfigDir: string | undefined;
const fixtureTokens = {
  accessToken: "test-access",
  refreshToken: "test-refresh",
  expiresAt: Date.now() + 3_600_000,
  accountId: "test-account",
};
function context(): RequestContext {
  return {
    provider: "xai",
    model: "grok-4.7",
    effort: "high",
    permissionMode: "default",
    sessionId: crypto.randomUUID(),
    turnId: "search-turn",
    cwd: "/workspace",
  };
}
function request(ctx: RequestContext): unknown {
  return translateRequestGrok(
    ctx,
    [{ role: "user", content: [{ type: "text", text: "Search X for release notes" }] }],
    [{ name: "Read" }],
  );
}
async function events(ctx: RequestContext): Promise<ProviderEvent[]> {
  return Array.fromAsync(
    streamWithRetry(
      ctx,
      {
        recoverableError: config.recoverableError!,
        startStreamAttempt: (ctx, body) => ({
          events: translateResponseGrok(xaiStream(ctx, body, new AbortController().signal)),
          abort() {},
        }),
      },
      () => request(ctx),
    ),
  );
}

describe("hosted search OAuth requests", () => {
  beforeEach(async () => {
    originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    configDir = mkdtempSync(join(tmpdir(), "hosted-search-wire-"));
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    await saveFor("xai", fixtureTokens);
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
    removeScratch(configDir);
  });

  test("sends both hosted tools and restrictions to the OAuth proxy with its identity headers", async () => {
    const ctx = context();
    ctx.xaiSearch = { web: { excludedDomains: ["example.com"] }, x: { fromDate: "2026-01-01" } };
    let calls = 0;
    globalThis.fetch = (async (url, init) => {
      calls++;
      expect(String(url)).toBe("https://cli-chat-proxy.grok.com/v1/responses");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
      expect(headers.get("x-authenticateresponse")).toBe("authenticate-response");
      expect(headers.get("x-grok-req-id")).toBe("search-turn");
      expect(headers.get("x-grok-model-override")).toBe("grok-build");
      const body = JSON.parse(String(init?.body));
      expect(body.tools).toEqual([
        { type: "function", name: "Read", parameters: { type: "object", properties: {} } },
        { type: "web_search", filters: { excluded_domains: ["example.com"] } },
        { type: "x_search", from_date: "2026-01-01" },
      ]);
      expect(body.include).toEqual(["reasoning.encrypted_content", "no_inline_citations"]);
      return new Response('data: {"type":"response.completed"}\n\n');
    }) as typeof fetch;
    expect((await events(ctx)).at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
    expect(calls).toBe(1);
  });

  test("degrades after HTTP entitlement denial and keeps domains on the web-only retry", async () => {
    const ctx = context();
    ctx.xaiSearch = { web: { allowedDomains: ["docs.example.com"] } };
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1)
        return new Response('{"error":{"message":"X search is not available for this account"}}', {
          status: 403,
        });
      return new Response('data: {"type":"response.completed"}\n\n');
    }) as typeof fetch;
    const output = await events(ctx);
    expect(bodies).toHaveLength(2);
    expect((bodies[1]!.tools as unknown[]).slice(1)).toEqual([
      { type: "web_search", filters: { allowed_domains: ["docs.example.com"] } },
    ]);
    expect(output.filter((event) => event.kind === "retry_status")).toHaveLength(1);
    expect(output.some((event) => event.kind === "error" || event.kind === "quota_exhausted")).toBe(
      false,
    );
    await saveFor("xai", { ...fixtureTokens, accountId: "another-test-account" });
    expect(JSON.stringify(request(ctx))).toContain('"type":"x_search"');
  });

  test("spent credits remain a clean terminal billing error without any retry or X downgrade", async () => {
    const ctx = context();
    let calls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        calls++;
        return new Response(
          '{"code":429,"error":"You ran out of credits. [WKE=personal-team-blocked:spending-limit]"}',
          { status: 429 },
        );
      },
      { preconnect: originalFetch.preconnect },
    );
    const output = await events(ctx);
    expect(calls).toBe(1);
    expect(output.filter((event) => event.kind === "retry_status")).toEqual([]);
    expect(output).toMatchObject([
      { kind: "quota_exhausted", meta: { providerContext: { failure: "billing" } } },
    ]);
    expect(JSON.stringify(request(ctx))).toContain('"type":"x_search"');
  });
});
