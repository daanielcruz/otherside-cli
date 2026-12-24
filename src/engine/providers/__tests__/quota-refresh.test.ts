import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSharedQuotaRecord } from "@/engine/providers/quota-cache.ts";
import {
  invalidateProviderQuota,
  providerUsagePayload,
  QUOTA_FAILURE_RETRY_COOLDOWN_MS,
  QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  quotaRefreshMeta,
  refreshProviderQuota,
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
  setQuotaRefreshNowForTests,
  syncSharedProviderQuota,
} from "@/engine/providers/quota-refresh.ts";
import { applyZaiQuotaWarning } from "@/engine/providers/zai/usage.ts";
import {
  applyProviderQuotaSnapshot,
  clearRoutingUsage,
  getRoutingUsage,
  setRoutingUsage,
  stopUsageSweepTimerForTests,
  warningForProvider,
} from "@/engine/session/usage/limits.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import { QUOTA_REFRESH_COOLDOWN_MS } from "@/engine/session/usage/quota-warning.ts";
import { normalizeRoutingUsageInput } from "@/engine/session/usage/routing-usage-normalize.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

let configDir = "";
let previousConfigDir: string | undefined;

beforeEach(async () => {
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = await mkdtemp(join(tmpdir(), "otherside-quota-refresh-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  await saveFor("zai", { apiKey: "fixture-key", user: { user_id: "quota-fixture" } });
});

afterEach(async () => {
  resetQuotaRefreshMetaForTests();
  setQuotaRefreshNowForTests(null);
  setQuotaRefresherForTests("zai", null);
  setQuotaRefresherForTests("codex", null);
  setQuotaRefresherForTests("antigravity", null);
  clearRoutingUsage();
  stopUsageSweepTimerForTests();
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  await rm(configDir, { recursive: true, force: true });
});

describe("refreshProviderQuota", () => {
  it("single-flights concurrent refreshes for the same provider", async () => {
    let fetchCount = 0;
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });

    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        return gate;
      },
      apply: () => {},
    });

    const first = refreshProviderQuota("zai");
    const second = refreshProviderQuota("zai");
    expect(quotaRefreshMeta("zai").inFlight).toBe(true);

    release({ ok: true });
    const [a, b] = await Promise.all([first, second]);
    expect(fetchCount).toBe(1);
    expect(a).toEqual({ ok: true, source: "network", data: { ok: true } });
    expect(b).toEqual({ ok: true, source: "network", data: { ok: true } });
    expect(quotaRefreshMeta("zai").inFlight).toBe(false);
  });

  it("preserves last-known-good routing state when fetch throws", async () => {
    const future = Date.now() + 60 * 60_000;
    setRoutingUsage("zai", {
      trackingStatus: "tracked",
      utilizationPct: 97,
      resetsAtEpochMs: future,
    });
    expect(getRoutingUsage("zai")?.utilizationPct).toBe(97);

    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        throw new Error("upstream timeout");
      },
      apply: () => {
        throw new Error("apply must not run on fetch failure");
      },
    });

    const outcome = await refreshProviderQuota("zai");
    expect(outcome).toEqual({ ok: false, error: "upstream timeout" });
    expect(getRoutingUsage("zai")?.utilizationPct).toBe(97);
    expect(quotaRefreshMeta("zai").lastError).toBe("upstream timeout");
    expect(quotaRefreshMeta("zai").lastErrorAtEpochMs).not.toBeNull();
  });

  it("skips on success cooldown and allows force bypass", async () => {
    let fetchCount = 0;
    setQuotaRefresherForTests("codex", {
      fetch: async () => {
        fetchCount += 1;
        return { primary: null, secondary: null };
      },
      apply: () => {},
    });

    const payload = { primary: null, secondary: null };
    const first = await refreshProviderQuota("codex");
    expect(first).toEqual({ ok: true, source: "network", data: payload });
    expect(fetchCount).toBe(1);

    // The cooldown skip serves the cached payload so display surfaces can
    // still render without a network hit.
    const second = await refreshProviderQuota("codex");
    expect(second).toEqual({ ok: true, source: "cache", data: payload });
    expect(fetchCount).toBe(1);

    const forced = await refreshProviderQuota("codex", { force: true });
    expect(forced).toEqual({ ok: true, source: "network", data: payload });
    expect(fetchCount).toBe(2);
  });

  it("skips on failure retry cooldown until the window elapses", async () => {
    let now = 1_000_000;
    setQuotaRefreshNowForTests(() => now);

    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        throw new Error("blip");
      },
      apply: () => {},
    });

    const failed = await refreshProviderQuota("zai");
    expect(failed).toEqual({ ok: false, error: "blip" });
    expect(fetchCount).toBe(1);

    const skipped = await refreshProviderQuota("zai");
    expect(skipped).toEqual({ ok: false, error: "blip" });
    expect(fetchCount).toBe(1);

    now += QUOTA_FAILURE_RETRY_COOLDOWN_MS + 1;
    const retried = await refreshProviderQuota("zai");
    expect(retried).toEqual({ ok: false, error: "blip" });
    expect(fetchCount).toBe(2);
  });

  it("returns unsupported for providers without a refresher", async () => {
    const outcome = await refreshProviderQuota("openai");
    expect(outcome).toEqual({ ok: true, source: "unsupported", data: null });
  });

  it("reads an xAI sign-in that names no account as having no usage, not as a failure", async () => {
    await saveFor("xai", {
      accessToken: "fixture-access",
      refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 10 * 60_000,
    });
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      expect(await refreshProviderQuota("xai", { force: true })).toEqual({
        ok: true,
        source: "unsupported",
        data: null,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(requests).toBe(0);
    expect(quotaRefreshMeta("xai")).toMatchObject({
      lastReadSource: "unsupported",
      lastError: null,
    });
  });

  it("success cooldown window matches QUOTA_REFRESH_COOLDOWN_MS", async () => {
    let now = 5_000_000;
    setQuotaRefreshNowForTests(() => now);
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        return null;
      },
      apply: () => {},
    });

    await refreshProviderQuota("zai");
    now += QUOTA_REFRESH_COOLDOWN_MS - 1;
    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "cache",
      data: null,
    });
    now += 1;
    expect(await refreshProviderQuota("zai")).toEqual({ ok: true, source: "network", data: null });
    expect(fetchCount).toBe(2);
  });

  it("never narrows the refresh gate below the manual network floor", async () => {
    let now = 9_000_000;
    setQuotaRefreshNowForTests(() => now);
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => ++fetchCount,
      apply: () => {},
    });
    await refreshProviderQuota("zai");
    now += QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS - 1;
    expect(await refreshProviderQuota("zai", { maxAgeMs: 0 })).toMatchObject({ source: "cache" });
    expect(fetchCount).toBe(1);
    now += 1;
    expect(await refreshProviderQuota("zai", { maxAgeMs: 0 })).toMatchObject({ source: "network" });
    expect(fetchCount).toBe(2);
  });

  it("reports the last completed read source and preserves errors while serving cache", async () => {
    let now = 9_000_000;
    setQuotaRefreshNowForTests(() => now);
    let fail = false;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        if (fail) throw new Error("temporary failure");
        return { windows: [] };
      },
      apply: () => {},
    });
    expect(quotaRefreshMeta("zai").lastReadSource).toBeNull();
    await providerUsagePayload("zai");
    expect(quotaRefreshMeta("zai").lastReadSource).toBe("network");
    await providerUsagePayload("zai");
    expect(quotaRefreshMeta("zai").lastReadSource).toBe("cache");
    now += QUOTA_REFRESH_COOLDOWN_MS;
    fail = true;
    await expect(providerUsagePayload("zai")).rejects.toThrow("temporary failure");
    await providerUsagePayload("zai");
    expect(quotaRefreshMeta("zai")).toMatchObject({
      lastReadSource: "cache",
      lastError: "temporary failure",
    });
    invalidateProviderQuota("zai");
    expect(quotaRefreshMeta("zai")).toMatchObject({ lastReadSource: null, lastError: null });
  });

  it("invalidates cache and quota state when credential identity changes", async () => {
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        return { fetchCount };
      },
      apply: (data) => {
        setRoutingUsage("zai", {
          trackingStatus: "tracked",
          utilizationPct: (data as { fetchCount: number }).fetchCount * 10,
        });
      },
    });

    await refreshProviderQuota("zai");
    expect(getRoutingUsage("zai")?.utilizationPct).toBe(10);

    invalidateProviderQuota("zai");
    expect(getRoutingUsage("zai")).toBeNull();
    expect(quotaRefreshMeta("zai").lastSuccessAtEpochMs).toBeNull();

    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "network",
      data: { fetchCount: 2 },
    });
    expect(fetchCount).toBe(2);
  });

  it("discards an in-flight response from a prior credential generation", async () => {
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let applyCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: () => gate,
      apply: () => {
        applyCount += 1;
      },
    });

    const pending = refreshProviderQuota("zai");
    invalidateProviderQuota("zai");
    release({ stale: true });

    expect(await pending).toEqual({
      ok: false,
      error: "credentials changed during usage refresh",
    });
    expect(applyCount).toBe(0);
    expect(quotaRefreshMeta("zai").lastSuccessAtEpochMs).toBeNull();
  });

  it("rejects a response when another process replaced the account during the fetch", async () => {
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let applied = 0;
    setQuotaRefresherForTests("zai", {
      fetch: () => gate,
      apply: () => {
        applied += 1;
      },
    });
    const pending = refreshProviderQuota("zai");
    await writeFile(
      join(configDir, "credentials.json"),
      JSON.stringify({
        zai: { apiKey: "another-fixture-key", user: { user_id: "another-account" } },
      }),
    );
    release({ wrongAccount: true });
    expect(await pending).toEqual({ ok: false, error: "credentials changed during usage refresh" });
    expect(applied).toBe(0);
    expect(quotaRefreshMeta("zai").lastSuccessAtEpochMs).toBeNull();
  });

  // Fetching usage can renew a near-expiry token and save it. That save is the same
  // account speaking with a new voice — the fetch's own result must survive it, or a
  // provider that renews on every fetch never shows usage at all.
  it("keeps a fetch whose own token renewal saved mid-flight", async () => {
    await saveFor("antigravity", {
      accessToken: "t1",
      refreshToken: "r1",
      expiresAt: 1,
      email: "account@placeholder.dev",
    });
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let applied = 0;
    setQuotaRefresherForTests("antigravity", {
      fetch: () => gate,
      apply: () => {
        applied += 1;
      },
    });

    const pending = refreshProviderQuota("antigravity");
    await saveFor("antigravity", {
      accessToken: "t2",
      refreshToken: "r1",
      expiresAt: 2,
      email: "account@placeholder.dev",
    });
    release({ fresh: true });

    expect(await pending).toEqual({ ok: true, source: "network", data: { fresh: true } });
    expect(applied).toBe(1);
  });

  it("keeps a Z.AI account's quota observation stable across token renewal", async () => {
    await saveFor("zai", {
      apiKey: "fixture-key",
      zcodeJwtToken: "old-fixture-token",
      user: { user_id: "quota-fixture" },
    });
    let release!: (value: unknown) => void;
    const pendingData = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let applied = 0;
    setQuotaRefresherForTests("zai", {
      fetch: () => pendingData,
      apply: () => {
        applied += 1;
      },
    });
    const pending = refreshProviderQuota("zai");
    await saveFor("zai", {
      apiKey: "fixture-key",
      zcodeJwtToken: "new-fixture-token",
      user: { user_id: "quota-fixture" },
    });
    release({ fresh: true });
    expect(await pending).toMatchObject({ ok: true, source: "network" });
    expect(applied).toBe(1);
  });

  it("still discards a fetch when the account itself changed mid-flight", async () => {
    await saveFor("antigravity", {
      accessToken: "t1",
      refreshToken: "r1",
      expiresAt: 1,
      email: "first@placeholder.dev",
    });
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    let applied = 0;
    setQuotaRefresherForTests("antigravity", {
      fetch: () => gate,
      apply: () => {
        applied += 1;
      },
    });

    const pending = refreshProviderQuota("antigravity");
    await saveFor("antigravity", {
      accessToken: "t9",
      refreshToken: "r9",
      expiresAt: 9,
      email: "second@placeholder.dev",
    });
    release({ stale: true });

    expect(await pending).toEqual({
      ok: false,
      error: "credentials changed during usage refresh",
    });
    expect(applied).toBe(0);
  });

  it("maxAgeMs narrows the manual-refresh window inside the success cooldown", async () => {
    let now = 9_000_000;
    setQuotaRefreshNowForTests(() => now);
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        return { fetchCount };
      },
      apply: () => {},
    });

    await refreshProviderQuota("zai");
    now += QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS - 1;
    // Inside the manual window: even a user-initiated refresh serves cache.
    expect(
      await refreshProviderQuota("zai", { maxAgeMs: QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS }),
    ).toEqual({ ok: true, source: "cache", data: { fetchCount: 1 } });
    now += 1;
    // Past the manual window but inside the default cooldown: manual refetches...
    expect(
      await refreshProviderQuota("zai", { maxAgeMs: QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS }),
    ).toEqual({ ok: true, source: "network", data: { fetchCount: 2 } });
    // ...while the default-window path still serves cache.
    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "cache",
      data: { fetchCount: 2 },
    });
    expect(fetchCount).toBe(2);
  });
});

describe("cross-process shared cache", () => {
  it("applies a shared recovery to routing and warnings before returning its cached bars", async () => {
    const now = Date.now();
    setQuotaRefreshNowForTests(() => now);
    const resetsAt = new Date(now + 3_600_000).toISOString();
    applyProviderQuotaSnapshot("zai", now - 60_000, () =>
      applyZaiQuotaWarning({
        level: null,
        windows: [{ label: "Weekly quota", limit: { utilization: 100, resetsAt } }],
      }),
    );
    expect(providerRouteability("zai", undefined, "glm-5.3").quotaBlocked).toBe(true);
    const recovered = {
      level: null,
      windows: [{ label: "Weekly quota", limit: { utilization: 18, resetsAt } }],
    };
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "quota-fixture",
      lastSuccessAtEpochMs: now,
      lastErrorAtEpochMs: null,
      lastError: null,
      data: recovered,
    });
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        throw new Error("unexpected network request");
      },
      apply: (data) => applyZaiQuotaWarning(data as typeof recovered),
    });

    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "cache",
      data: recovered,
    });
    expect(fetchCount).toBe(0);
    expect(providerRouteability("zai", undefined, "glm-5.3").usable).toBe(true);
    expect(warningForProvider("zai")).toBeNull();
  });

  it("adopts a newer sibling observation inside the local success cooldown", async () => {
    let now = Date.now();
    setQuotaRefreshNowForTests(() => now);
    const resetsAt = new Date(now + 3_600_000).toISOString();
    const exhausted = {
      level: null,
      windows: [{ label: "Weekly quota", limit: { utilization: 100, resetsAt } }],
    };
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        return exhausted;
      },
      apply: (data) => applyZaiQuotaWarning(data as typeof exhausted),
    });
    await refreshProviderQuota("zai");
    expect(providerRouteability("zai", undefined, "glm-5.3").quotaBlocked).toBe(true);
    now += 10_000;
    const recovered = {
      level: null,
      windows: [{ label: "Weekly quota", limit: { utilization: 18, resetsAt } }],
    };
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "quota-fixture",
      lastSuccessAtEpochMs: now,
      lastErrorAtEpochMs: null,
      lastError: null,
      data: recovered,
    });

    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "cache",
      data: recovered,
    });
    expect(fetchCount).toBe(1);
    expect(providerRouteability("zai", undefined, "glm-5.3").usable).toBe(true);
    expect(quotaRefreshMeta("zai").lastSuccessAtEpochMs).toBe(now);
  });

  it("does not reapply an unchanged cached observation over newer routing state", async () => {
    const payload = { windows: [] };
    let applyCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => payload,
      apply: () => {
        applyCount += 1;
        clearRoutingUsage("zai");
      },
    });
    await refreshProviderQuota("zai");
    setRoutingUsage("zai", { trackingStatus: "tracked", balanceStatus: "exhausted" });

    expect(await refreshProviderQuota("zai")).toEqual({ ok: true, source: "cache", data: payload });
    expect(applyCount).toBe(1);
    expect(providerRouteability("zai").quotaBlocked).toBe(true);
  });

  it("adopts a sibling session's fresh shared observation instead of refetching", async () => {
    let now = 2_000_000;
    setQuotaRefreshNowForTests(() => now);
    let fetchCount = 0;
    const refresher = {
      fetch: async () => {
        fetchCount += 1;
        return { windows: [] };
      },
      apply: () => {},
    };
    setQuotaRefresherForTests("zai", refresher);

    // First session fetches over the network and shares the observation.
    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "network",
      data: { windows: [] },
    });
    expect(fetchCount).toBe(1);

    // A second session starting fresh (cold in-memory state) inside the shared
    // cooldown window adopts the shared record instead of polling again.
    resetQuotaRefreshMetaForTests();
    setQuotaRefreshNowForTests(() => now);
    setQuotaRefresherForTests("zai", refresher);
    now += QUOTA_REFRESH_COOLDOWN_MS - 1;
    expect(await refreshProviderQuota("zai")).toEqual({
      ok: true,
      source: "cache",
      data: { windows: [] },
    });
    expect(fetchCount).toBe(1);
  });

  it("preserves the original observation time when adopting a shared payload", () => {
    const observedAt = Date.now() - 5 * 60_000;
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "quota-fixture",
      lastSuccessAtEpochMs: observedAt,
      lastErrorAtEpochMs: null,
      lastError: null,
      data: {
        level: null,
        windows: [{ label: "Weekly quota", limit: { utilization: 18, resetsAt: null } }],
      },
    });
    syncSharedProviderQuota("zai");
    expect(getRoutingUsage("zai")?.observedAtEpochMs).toBe(observedAt);
  });

  it("does not replace a newer runtime observation with older shared data", () => {
    const now = Date.now();
    setRoutingUsage("zai", {
      trackingStatus: "tracked",
      balanceStatus: "exhausted",
      observedAtEpochMs: now,
    });
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "quota-fixture",
      lastSuccessAtEpochMs: now - 60_000,
      lastErrorAtEpochMs: null,
      lastError: null,
      data: {
        level: null,
        windows: [{ label: "Weekly quota", limit: { utilization: 18, resetsAt: null } }],
      },
    });
    syncSharedProviderQuota("zai");
    expect(getRoutingUsage("zai")?.balanceStatus).toBe("exhausted");
  });

  it("ignores another account's observation", () => {
    setRoutingUsage("zai", { trackingStatus: "tracked", balanceStatus: "exhausted" });
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "another-account",
      lastSuccessAtEpochMs: Date.now() + 1_000,
      lastErrorAtEpochMs: null,
      lastError: null,
      data: null,
    });
    syncSharedProviderQuota("zai");
    expect(getRoutingUsage("zai")?.balanceStatus).toBe("exhausted");
    expect(quotaRefreshMeta("zai").lastSuccessAtEpochMs).toBeNull();
  });

  it("does not share quota when no account identity can be established", async () => {
    await saveFor("zai", {});
    setRoutingUsage("zai", { trackingStatus: "tracked", balanceStatus: "exhausted" });
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "",
      lastSuccessAtEpochMs: Date.now(),
      lastErrorAtEpochMs: null,
      lastError: null,
      data: null,
    });
    syncSharedProviderQuota("zai");
    expect(getRoutingUsage("zai")?.balanceStatus).toBe("exhausted");
  });

  it("clears an exhausted observation when shared usage successfully reports null", () => {
    const now = Date.now();
    setRoutingUsage("zai", {
      trackingStatus: "tracked",
      balanceStatus: "exhausted",
      observedAtEpochMs: now - 60_000,
    });
    writeSharedQuotaRecord("zai", {
      accountFingerprint: "quota-fixture",
      lastSuccessAtEpochMs: now,
      lastErrorAtEpochMs: null,
      lastError: null,
      data: null,
    });
    syncSharedProviderQuota("zai");
    expect(getRoutingUsage("zai")).toBeNull();
  });

  it("stamps a shared error so peer sessions back off the failure window", async () => {
    let now = 3_000_000;
    setQuotaRefreshNowForTests(() => now);
    let fetchCount = 0;
    const refresher = {
      fetch: async () => {
        fetchCount += 1;
        throw new Error("429");
      },
      apply: () => {},
    };
    setQuotaRefresherForTests("zai", refresher);

    await refreshProviderQuota("zai");
    expect(fetchCount).toBe(1);

    // A peer with no payload of its own must not re-hit the API inside the
    // shared failure window.
    resetQuotaRefreshMetaForTests();
    setQuotaRefreshNowForTests(() => now);
    setQuotaRefresherForTests("zai", refresher);
    now += QUOTA_FAILURE_RETRY_COOLDOWN_MS - 1;
    await expect(providerUsagePayload("zai")).rejects.toThrow("429");
    expect(fetchCount).toBe(1);
  });
});

describe("providerUsagePayload", () => {
  it("returns the fetched payload and the cached payload on cooldown skips", async () => {
    let fetchCount = 0;
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        fetchCount += 1;
        return { windows: [] };
      },
      apply: () => {},
    });

    expect(await providerUsagePayload<{ windows: unknown[] }>("zai")).toEqual({ windows: [] });
    expect(await providerUsagePayload<{ windows: unknown[] }>("zai")).toEqual({ windows: [] });
    expect(fetchCount).toBe(1);
  });

  it("throws the fetch error, and rethrows the last error on a cacheless cooldown skip", async () => {
    setQuotaRefresherForTests("zai", {
      fetch: async () => {
        throw new Error("upstream timeout");
      },
      apply: () => {},
    });

    await expect(providerUsagePayload("zai")).rejects.toThrow("upstream timeout");
    // Failure cooldown with no cached payload: surfaces the stored error
    // instead of pretending the provider reported nothing.
    await expect(providerUsagePayload("zai")).rejects.toThrow("upstream timeout");
  });

  it("returns null for providers without a refresher", async () => {
    expect(await providerUsagePayload("openai")).toBeNull();
  });
});

describe("normalizeRoutingUsageInput reset-epoch inheritance", () => {
  it("does not inherit a past previous reset epoch", () => {
    const past = Date.now() - 60_000;
    const normalized = normalizeRoutingUsageInput(
      { trackingStatus: "tracked", utilizationPct: 50 },
      {
        trackingStatus: "tracked",
        observedAtEpochMs: Date.now() - 10_000,
        balanceStatus: "available",
        utilizationPct: 90,
        resetsAtEpochMs: past,
      },
    );
    expect(normalized?.resetsAtEpochMs).toBeUndefined();
    expect(normalized?.utilizationPct).toBe(50);
  });

  it("inherits a future previous reset epoch when input omits one", () => {
    const future = Date.now() + 60_000;
    const normalized = normalizeRoutingUsageInput(
      { trackingStatus: "tracked", utilizationPct: 50 },
      {
        trackingStatus: "tracked",
        observedAtEpochMs: Date.now() - 10_000,
        balanceStatus: "available",
        utilizationPct: 90,
        resetsAtEpochMs: future,
      },
    );
    expect(normalized?.resetsAtEpochMs).toBe(future);
  });
});
