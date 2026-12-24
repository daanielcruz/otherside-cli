import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import {
  cachedProviderBalance,
  cachedProviderUsage,
  QUOTA_FAILURE_RETRY_COOLDOWN_MS,
  QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  quotaRefreshMeta,
  resetQuotaRefreshMetaForTests,
  setQuotaRefreshNowForTests,
} from "@/engine/providers/quota-refresh.ts";
import { accountUsage, loadProviderUsage } from "@/engine/session/usage/account.ts";
import { getProviderScopeEntries } from "@/engine/session/usage/limits.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  readExtraSignIn,
  removeExtraSignIn,
  replaceExtraSignInCredential,
} from "@/kernel/storage/extra-sign-ins.ts";

const originalFetch = globalThis.fetch;
const sent: RequestInit[] = [];
const replies: (Response | Promise<Response>)[] = [];
let previousConfig: string | undefined;
let root: string;
let now: number;

beforeEach(() => {
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), "extra-usage-"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  now = Date.now();
  resetQuotaRefreshMetaForTests();
  setQuotaRefreshNowForTests(() => now);
  sent.length = replies.length = 0;
  globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    sent.push(init);
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected usage request");
    return reply;
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetQuotaRefreshMetaForTests();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function add(provider: ProviderId, kind: string, credential: unknown) {
  return addExtraSignIn(provider, () => ({ kind, credential, addedAt: "fixture", install: {} }));
}

function tokens(name: string) {
  return {
    accessToken: `${name}-access`,
    refreshToken: `${name}-refresh`,
    expiresAt: Date.now() + 3_600_000,
    scopes: ["user:inference", "user:profile"],
    accountId: name,
    accountUuid: name,
  };
}

function authorization(request: RequestInit) {
  return new Headers(request.headers).get("Authorization");
}

function kimi(used: number) {
  return Response.json({ usage: { used, limit: 100 } });
}

it("does not poll extras in the overview and coalesces only identical reads", async () => {
  const first = await add("kimi", "api_key", { apiKey: "first" });
  const second = await add("kimi", "api_key", { apiKey: "second" });
  const scopes = getProviderScopeEntries("kimi");
  await accountUsage();
  expect(sent).toHaveLength(0);
  replies.push(kimi(98), kimi(22));
  const [a, same, b] = await Promise.all([
    loadProviderUsage("kimi", first),
    loadProviderUsage("kimi", first),
    loadProviderUsage("kimi", second),
  ]);
  expect(a).toMatchObject({ source: "network", data: { summary: { used: 98 } } });
  expect(same).toEqual(a);
  expect(b).toMatchObject({ data: { summary: { used: 22 } } });
  expect(await loadProviderUsage("kimi", first)).toMatchObject({ ...a, source: "cache" });
  expect(sent.map(authorization)).toEqual(["Bearer first", "Bearer second"]);
  expect(cachedProviderUsage("kimi")).toBeNull();
  expect(getProviderScopeEntries("kimi")).toEqual(scopes);
});

it("keeps a failed refresh and its last good data scoped to one extra until retry", async () => {
  const id = await add("kimi", "api_key", { apiKey: "own" });
  replies.push(kimi(45), new Response("unavailable", { status: 503 }), kimi(50));
  const good = await loadProviderUsage("kimi", id);
  now += QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS;
  const failed = await loadProviderUsage("kimi", id);
  expect(failed).toMatchObject({
    status: "error",
    data: good.data,
    fetchedAtEpochMs: good.fetchedAtEpochMs,
  });
  expect(await loadProviderUsage("kimi", id)).toEqual(failed);
  expect(quotaRefreshMeta("kimi").lastError).toBeNull();
  now += QUOTA_FAILURE_RETRY_COOLDOWN_MS;
  expect(await loadProviderUsage("kimi", id)).toMatchObject({
    source: "network",
    data: { summary: { used: 50 } },
  });
  expect(sent).toHaveLength(3);
});

it("rejects a late response after a key changes under the same id", async () => {
  const id = await add("kimi", "api_key", { apiKey: "old" });
  const delayed = Promise.withResolvers<Response>();
  replies.push(delayed.promise, kimi(25));
  const old = loadProviderUsage("kimi", id);
  await replaceExtraSignInCredential("kimi", id, () => ({ apiKey: "new" }));
  const current = await loadProviderUsage("kimi", id);
  expect(current).toMatchObject({ data: { summary: { used: 25 } } });
  delayed.resolve(kimi(99));
  expect(await old).toMatchObject({ status: "error", data: null });
  expect(await loadProviderUsage("kimi", id)).toMatchObject({ ...current, source: "cache" });
  expect(sent.map(authorization)).toEqual(["Bearer old", "Bearer new"]);
});

it("never uses the standard balance or credential after removal, even for a pending read", async () => {
  await saveFor("deepseek", { apiKey: "standard" });
  const id = await add("deepseek", "api_key", { apiKey: "extra" });
  const delayed = Promise.withResolvers<Response>();
  replies.push(
    Response.json({ is_available: true }),
    Response.json({ is_available: false }),
    delayed.promise,
  );
  const standard = await loadProviderUsage("deepseek");
  const balance = cachedProviderBalance("deepseek");
  expect(balance?.usable).toBe(true);
  const meta = quotaRefreshMeta("deepseek");
  const previous = await loadProviderUsage("deepseek", id);
  expect(previous).toMatchObject({ data: { isAvailable: false } });
  now += QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS;
  const extra = loadProviderUsage("deepseek", id);
  await removeExtraSignIn("deepseek", id);
  delayed.resolve(Response.json({ is_available: false }));
  expect(await extra).toMatchObject({ status: "error", data: null });
  for (const missing of [id, ""]) {
    expect(await loadProviderUsage("deepseek", missing)).toMatchObject({
      status: "error",
      data: null,
    });
  }
  expect(sent.map(authorization)).toEqual(["Bearer standard", "Bearer extra", "Bearer extra"]);
  expect(cachedProviderUsage("deepseek")).toEqual(standard.data);
  expect(cachedProviderBalance("deepseek")).toEqual(balance);
  expect(quotaRefreshMeta("deepseek")).toEqual(meta);
});

it("reads plan levels for two providers with the same extra id without writing standard plans", async () => {
  await saveFor("zai", { zcodeJwtToken: "standard", plan: "standard" });
  await saveFor("minimax", { apiKey: "standard", plan: "standard" });
  const zai = await add("zai", "api_key", { apiKey: "glm-extra" });
  const minimax = await add("minimax", "api_key", { apiKey: "minimax-extra" });
  replies.push(
    Response.json({ data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", percentage: 90 }] } }),
    Response.json({ tier: "plus", model_remains: [{ current_interval_remaining_percent: 25 }] }),
  );
  expect(await loadProviderUsage("zai", zai)).toMatchObject({
    data: { level: "GLM Coding Pro" },
  });
  expect(await loadProviderUsage("minimax", minimax)).toMatchObject({
    data: { level: "plus" },
  });
  expect(sent.map(authorization)).toEqual(["glm-extra", "Bearer minimax-extra"]);
  expect(credentialsSnapshot().zai?.plan).toBe("standard");
  expect(credentialsSnapshot().minimax?.plan).toBe("standard");
});

it("does not fetch unsupported methods or reuse another method's payload", async () => {
  const cases = [
    ["anthropic", "api_key", { apiKey: "fixture" }],
    ["anthropic", "bedrock", { region: "us-east-1", apiKey: "fixture" }],
    ["anthropic", "oauth", { ...tokens("extra"), scopes: ["user:inference"] }],
    ["codex", "api_key", { apiKey: "fixture" }],
    ["xai", "oauth", { ...tokens("extra"), accountId: undefined }],
  ] as const;
  for (const [provider, kind, credential] of cases) {
    const id = await add(provider, kind, credential);
    expect(await loadProviderUsage(provider, id)).toMatchObject({
      status: "loaded",
      source: "unsupported",
      data: null,
    });
  }
  expect(sent).toHaveLength(0);
});

it("keeps both xAI billing requests on an extra with no standard sign-in", async () => {
  const id = await add("xai", "oauth", tokens("extra"));
  replies.push(
    Response.json({ config: {} }),
    Response.json({ config: { monthlyLimit: { val: 100 }, used: { val: 12 } } }),
  );
  expect(await loadProviderUsage("xai", id)).toMatchObject({
    source: "network",
    data: { windows: [{ limit: { utilization: 12 } }] },
  });
  expect(sent.map(authorization)).toEqual(["Bearer extra-access", "Bearer extra-access"]);
  expect(sent.map(({ headers }) => new Headers(headers).get("x-userid"))).toEqual([
    "extra",
    "extra",
  ]);
});

for (const provider of ["anthropic", "codex", "xai"] as const) {
  it(`${provider} renews only the selected sign-in after 401 and keeps its cooldown`, async () => {
    const standard = tokens("standard");
    await saveFor(provider, standard);
    const id = await add(provider, "oauth", tokens("extra"));
    const renewed = "renewed-access";
    replies.push(
      new Response("expired", { status: 401 }),
      Response.json({
        access_token: renewed,
        refresh_token: "renewed-refresh",
        expires_in: 3600,
        scope: standard.scopes.join(" "),
      }),
      Response.json({
        five_hour: { utilization: 12 },
        rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18_000 } },
        config: { creditUsagePercent: 12 },
      }),
    );
    const result = await loadProviderUsage(provider, id);
    expect(result).toMatchObject({ status: "loaded", source: "network" });
    expect(result.data).not.toBeNull();
    expect(sent).toHaveLength(3);
    expect(sent.map(authorization)).toEqual(["Bearer extra-access", null, `Bearer ${renewed}`]);
    expect(String(sent[1]?.body)).toContain("extra-refresh");
    expect(sent.every((request) => "tls" in request)).toBe(true);
    if (provider === "codex")
      expect(new Headers(sent[2]?.headers).get("ChatGPT-Account-Id")).toBe("extra");
    if (provider === "xai") expect(new Headers(sent[2]?.headers).get("x-userid")).toBe("extra");
    expect(credentialsSnapshot()[provider]).toEqual(standard);
    expect(readExtraSignIn(credentialsSnapshot(), provider, id)?.credential).toMatchObject({
      accessToken: renewed,
    });
    expect(await loadProviderUsage(provider, id)).toMatchObject({
      ...result,
      source: "cache",
    });
    expect(cachedProviderUsage(provider)).toBeNull();
  });
}
