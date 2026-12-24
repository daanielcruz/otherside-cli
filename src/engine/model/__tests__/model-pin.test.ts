import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRuntimeModel, resetRuntimeModelsForTests } from "@/engine/model/catalog.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { writeSharedQuotaRecord } from "@/engine/providers/quota-cache.ts";
import { resetQuotaRefreshMetaForTests } from "@/engine/providers/quota-refresh.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  setRoutingUsage,
} from "@/engine/session/usage/limits.ts";
import {
  clearProviderCooldowns,
  markProviderCooldown,
} from "@/engine/session/usage/provider-health.ts";
import { type CredentialsBundle, saveFor } from "@/kernel/storage/credentials.ts";
import { resolveModelPin } from "../facts/model-pin.ts";

registerAllProviders();

const ALL_PROVIDERS = (): CredentialsBundle =>
  ({
    anthropic: { accessToken: "x", refreshToken: "fixture-refresh", expiresAt: 4_000_000_000_000 },
    codex: { accessToken: "x" },
    antigravity: { accessToken: "x" },
  }) as unknown as CredentialsBundle;

beforeEach(() => {
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  setCredentialsLoaderForTests(ALL_PROVIDERS);
});

afterEach(() => {
  setCredentialsLoaderForTests(null);
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  resetRuntimeModelsForTests();
});

describe("resolveModelPin", () => {
  it("admits a recovered pin from shared usage without opening a panel", async () => {
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    const configDir = await mkdtemp(join(tmpdir(), "otherside-pin-recovery-"));
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    resetQuotaRefreshMetaForTests();
    await saveFor("zai", { apiKey: "fixture-key", user: { user_id: "quota-fixture" } });
    setCredentialsLoaderForTests(() => ({ zai: { apiKey: "fixture-key" } }));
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
      data: {
        level: null,
        windows: [{ label: "Weekly quota", limit: { utilization: 18, resetsAt: null } }],
      },
    });
    try {
      expect(resolveModelPin("zai", "glm-5.3", "codex")).toEqual({
        ok: true,
        resolution: { provider: "zai", model: "glm-5.3" },
      });
    } finally {
      resetQuotaRefreshMetaForTests();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it("resolves a model carried by the named provider", () => {
    const result = resolveModelPin("codex", "gpt-6.1-terra");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.resolution.provider).toBe("codex");
      expect(result.resolution.model).toBe("gpt-6.1-terra");
    }
  });

  it.each([
    "gpt-5.6-terra",
    "gpt-5.6-terra[1m]",
  ])("resolves a saved agent pin %s to Terra 6.1 only on Codex", (model) => {
    expect(resolveModelPin("codex", model)).toEqual({
      ok: true,
      resolution: { provider: "codex", model: "gpt-6.1-terra" },
    });
    expect(resolveModelPin("anthropic", model).ok).toBe(false);
  });

  it.each([
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.1-pro",
  ])("resolves a saved agent pin %s to Gemini 4 Hydrogen", (model) => {
    expect(resolveModelPin("antigravity", model)).toEqual({
      ok: true,
      resolution: { provider: "antigravity", model: "gemini-4-hydrogen" },
    });
  });

  it("resolves a saved agent pin gemini-4-argon to Gemini 4 Carbon", () => {
    expect(resolveModelPin("antigravity", "gemini-4-argon")).toEqual({
      ok: true,
      resolution: { provider: "antigravity", model: "gemini-4-carbon" },
    });
  });

  it.each([
    ["anthropic", "claude-fable-5-1"],
    ["anthropic", "claude-mythos-5-1"],
    ["antigravity", "gpt-oss-120b-medium"],
    ["antigravity", "claude-sonnet-4-6"],
    ["antigravity", "claude-opus-4-6-thinking"],
  ] as const)("refuses a pin on %s/%s, which the provider no longer offers", (provider, model) => {
    expect(resolveModelPin(provider, model).ok).toBe(false);
  });

  it("pins duplicate model ids to the named provider, never a sibling", () => {
    const result = resolveModelPin("antigravity", "claude-opus-5-5");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.resolution.provider).toBe("antigravity");
  });

  it.each([
    ["anthropic", "claude-fable-4"],
    ["anthropic", "fable-4"],
    ["anthropic", "claude-opus-4-5"],
    ["anthropic", "opus-4-5"],
    ["antigravity", "gemini-3-flash"],
    ["antigravity", "gemini-3.5-flash-high"],
  ])("refuses unavailable pin %s/%s without choosing a sibling", (provider, model) => {
    expect(resolveModelPin(provider, model).ok).toBe(false);
  });

  it("rejects an unknown provider id", () => {
    const result = resolveModelPin("not-a-provider", "gpt-6.1-terra");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('unknown provider "not-a-provider"');
  });

  it("rejects a model the named provider does not carry, hinting at carriers", () => {
    const result = resolveModelPin("anthropic", "gpt-6.1-terra");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('not available on provider "anthropic"');
      expect(result.error).toContain("codex");
    }
  });

  it("rejects a provider without configured credentials, naming the login fix", () => {
    setCredentialsLoaderForTests(
      () =>
        ({
          anthropic: {
            accessToken: "x",
            refreshToken: "fixture-refresh",
            expiresAt: 4_000_000_000_000,
          },
        }) as unknown as CredentialsBundle,
    );
    const result = resolveModelPin("codex", "gpt-6.1-terra");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("no configured credentials");
      expect(result.error).toContain("Run `/login codex` or set its API-key env var.");
    }
  });

  it("reports the real blocked reason when credentials exist but the provider is unavailable", () => {
    markProviderCooldown("codex", Date.now() + 60_000, "rate_limited");
    const result = resolveModelPin("codex", "gpt-6.1-terra");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("temporarily unavailable");
      expect(result.error).toContain("cooldown");
      expect(result.error).not.toContain("no configured credentials");
    }
  });

  it("never blocks a pin predictively below 100% utilization", () => {
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      balanceStatus: "available",
      utilizationPct: 99,
    });
    expect(resolveModelPin("anthropic", "claude-opus-5-5").ok).toBe(true);
    expect(resolveModelPin("anthropic", "claude-opus-5-5", "anthropic").ok).toBe(true);
  });

  it("refuses a pin to an exhausted provider — even the caller's own session provider", () => {
    const resetsAtEpochMs = Date.now() + 3_600_000;
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      balanceStatus: "exhausted",
      utilizationPct: 100,
      resetsAtEpochMs,
    });
    for (const activeProvider of [undefined, "anthropic" as const]) {
      const refused = resolveModelPin("anthropic", "claude-opus-5-5", activeProvider);
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error).toContain("QuotaExhaustedError");
        expect(refused.error).toContain('"anthropic"');
        expect(refused.error).toContain("exhausted its quota/balance");
        expect(refused.error).toContain("resets");
      }
    }
    // Live recovery re-admits the pin immediately — no synthetic cooldown.
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      balanceStatus: "available",
      utilizationPct: 10,
    });
    expect(resolveModelPin("anthropic", "claude-opus-5-5", "anthropic").ok).toBe(true);
  });

  it("resolves a unique family shorthand to its catalog id", () => {
    const result = resolveModelPin("anthropic", "fable-5-2");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.resolution.model).toBe("claude-fable-5-2");
  });

  it("resolves a bare family name with no version to its catalog id", () => {
    const result = resolveModelPin("anthropic", "mythos");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.resolution.model).toBe("claude-mythos-5-2");
  });

  it("resolves another bare family name with no version to its catalog id", () => {
    const result = resolveModelPin("anthropic", "haiku");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.resolution.model).toBe("claude-haiku-5-5");
  });

  it("fails a fabricated family name that names more than one model in the provider's catalog", () => {
    registerRuntimeModel({
      id: "codex-widget-alpha",
      displayName: "Widget Alpha",
      contextWindow: 100_000,
      provider: "codex",
      efforts: [],
      defaultEffort: null,
    });
    registerRuntimeModel({
      id: "codex-widget-beta",
      displayName: "Widget Beta",
      contextWindow: 100_000,
      provider: "codex",
      efforts: [],
      defaultEffort: null,
    });
    const result = resolveModelPin("codex", "widget");
    expect(result.ok).toBe(false);
  });

  it("does not take the family path for a base that still carries digits", () => {
    const result = resolveModelPin("anthropic", "fable-4");
    expect(result.ok).toBe(false);
  });

  it("lists the provider's models when the pin matches nothing anywhere", () => {
    const result = resolveModelPin("anthropic", "not-a-model");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("claude-fable-5-2");
  });

  it("normalizes a context-window variant to its catalog id", () => {
    const result = resolveModelPin("anthropic", "claude-opus-5-5[1m]");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.resolution.model).toBe("claude-opus-5-5");
  });
});
