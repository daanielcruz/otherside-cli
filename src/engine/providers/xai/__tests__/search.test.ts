import { describe, expect, test } from "bun:test";
import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { config } from "@/engine/providers/xai/config.ts";
import { translateRequestGrok } from "@/engine/providers/xai/translate.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { parseHostedSearchSettings } from "@/kernel/config/search.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

function context(): RequestContext {
  return {
    provider: "xai",
    model: "grok-4.7",
    effort: "high",
    permissionMode: "default",
    sessionId: crypto.randomUUID(),
    cwd: "/workspace",
  };
}
const tools = [{ name: "Read", input_schema: { type: "object", properties: {} } }];
function request(ctx = context(), declarations: unknown[] = tools): Record<string, unknown> {
  return translateRequestGrok(ctx, [], declarations) as Record<string, unknown>;
}

describe("hosted search requests", () => {
  test("declares unrestricted searches once without client functions", () => {
    const body = request(context(), [
      ...tools,
      { name: "WebSearch" },
      { name: "web_search" },
      { name: "x_search" },
    ]);
    expect(body.tools).toEqual([
      { type: "function", name: "Read", parameters: { type: "object", properties: {} } },
      { type: "web_search" },
      { type: "x_search" },
    ]);
    expect(body.include).toEqual(["reasoning.encrypted_content", "no_inline_citations"]);
  });
  test("omits hosted tools on auxiliary requests", () => {
    expect(request(context(), []).tools).toBeUndefined();
  });
  test("enables hosted tools for a search-only toolset", () => {
    expect(request(context(), [{ name: "WebSearch" }]).tools).toEqual([
      { type: "web_search" },
      { type: "x_search" },
    ]);
  });
  test("sends domain filters and X dates at request level", () => {
    const ctx = context();
    ctx.xaiSearch = {
      web: { allowedDomains: ["docs.example.com"] },
      x: { fromDate: "2026-01-01", toDate: "2026-02-01" },
    };
    expect(request(ctx).tools).toEqual([
      { type: "function", name: "Read", parameters: { type: "object", properties: {} } },
      { type: "web_search", filters: { allowed_domains: ["docs.example.com"] } },
      { type: "x_search", from_date: "2026-01-01", to_date: "2026-02-01" },
    ]);
  });
  test("sends excluded domains under filters", () => {
    const ctx = context();
    ctx.xaiSearch = { web: { excludedDomains: ["example.com"] } };
    expect((request(ctx).tools as unknown[])[1]).toEqual({
      type: "web_search",
      filters: { excluded_domains: ["example.com"] },
    });
  });
  test("empty controls leave both tools unrestricted", () => {
    const ctx = context();
    ctx.xaiSearch = { web: { allowedDomains: [], excludedDomains: [] }, x: {} };
    expect((request(ctx).tools as unknown[]).slice(1)).toEqual([
      { type: "web_search" },
      { type: "x_search" },
    ]);
  });
  test.each([
    { web: { allowedDomains: ["a"], excludedDomains: ["b"] } },
    { web: { allowedDomains: ["a", "b", "c", "d", "e", "f"] } },
    { x: { fromDate: "2026-02-30" } },
    { x: { fromDate: "2026-2-01" } },
    { x: { fromDate: "0000-01-01" } },
    { x: { fromDate: "2026-03-01", toDate: "2026-02-01" } },
    { x: { allowedHandles: ["example"] } },
    { web: { enableImageUnderstanding: true } },
  ])("rejects invalid or unsupported controls %j", (value) => {
    expect(() => parseHostedSearchSettings(value)).toThrow();
  });
  test("accepts open-ended and same-day date boundaries", () => {
    expect(parseHostedSearchSettings({ x: { toDate: "2024-02-29" } })).toEqual({
      x: { toDate: "2024-02-29" },
    });
    expect(
      parseHostedSearchSettings({ x: { fromDate: "2026-01-01", toDate: "2026-01-01" } }),
    ).toBeDefined();
  });
});

describe("X search account failures", () => {
  const body = JSON.stringify({ error: { message: "X search is not available for this account" } });
  function failure() {
    return new ProviderHttpError({ provider: "xai", status: 403, body });
  }
  test("classifies an entitlement denial as an account failure", () => {
    expect(resolveProviderError({ provider: "xai", status: 403, body })).toMatchObject({
      class: "auth",
      failure: "auth",
      retryable: false,
    });
  });
  test("retries web-only once without changing another session", async () => {
    const ctx = context();
    const bodies: Record<string, unknown>[] = [];
    const events: ProviderEvent[] = [];
    for await (const event of streamWithRetry(
      ctx,
      {
        recoverableError: config.recoverableError!,
        startStreamAttempt: (_ctx, body) => ({
          abort() {},
          events: (async function* () {
            bodies.push(body as Record<string, unknown>);
            if (bodies.length === 1) throw failure();
            yield { kind: "text_delta", text: "Web results" } as const;
            yield { kind: "message_stop", stop_reason: "stop" } as const;
          })(),
        }),
      },
      () => request(ctx),
    ))
      events.push(event);
    expect(bodies).toHaveLength(2);
    expect((bodies[0]!.tools as unknown[]).slice(1)).toEqual([
      { type: "web_search" },
      { type: "x_search" },
    ]);
    expect((bodies[1]!.tools as unknown[]).slice(1)).toEqual([{ type: "web_search" }]);
    expect(events.filter((event) => event.kind === "retry_status")).toMatchObject([
      { reason: "X search is unavailable for this account; continuing with web search only." },
    ]);
    expect(events.filter((event) => event.kind === "turn_notice")).toEqual([
      {
        kind: "turn_notice",
        text: "X search is unavailable for this account; continuing with web search only.",
        level: "notice",
      },
    ]);
    expect(events.some((event) => event.kind === "error")).toBe(false);
    expect((request(ctx).tools as unknown[]).slice(1)).toEqual([{ type: "web_search" }]);
    expect((request().tools as unknown[]).slice(1)).toEqual([
      { type: "web_search" },
      { type: "x_search" },
    ]);
    expect(config.recoverableError!(failure(), ctx).kind).toBe("fail");
  });
  test("in-flight requests each recover but announce an account downgrade only once", () => {
    const first = context();
    const concurrent = { ...first };
    expect(config.recoverableError!(failure(), first)).toMatchObject({
      kind: "retry",
      notice: "X search is unavailable for this account; continuing with web search only.",
    });
    const retry = config.recoverableError!(failure(), concurrent);
    expect(retry).toMatchObject({ kind: "retry" });
    expect(retry).not.toHaveProperty("notice");
    expect(config.recoverableError!(failure(), concurrent).kind).toBe("fail");
  });
  test("does not degrade for content refusal or parameter validation", () => {
    const ctx = context();
    for (const message of [
      "X search content violates usage guidelines.",
      "x_search from_date is invalid",
    ]) {
      const error = new ProviderHttpError({
        provider: "xai",
        status: 403,
        body: JSON.stringify({ error: { message } }),
      });
      expect(config.recoverableError!(error, ctx).kind).toBe("fail");
    }
    expect((request(ctx).tools as unknown[]).slice(1)).toHaveLength(2);
  });
});
