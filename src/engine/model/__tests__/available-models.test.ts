import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { availableModelListing } from "@/engine/model/facts/available-models.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  setRoutingUsage,
  setUsageLimits,
} from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

registerAllProviders();

const codexAndAnthropicCreds = (): CredentialsBundle =>
  ({
    codex: { accessToken: "x" },
    anthropic: { accessToken: "x", refreshToken: "fixture-refresh", expiresAt: 4_000_000_000_000 },
  }) as unknown as CredentialsBundle;

const zaiOnlyCreds = (): CredentialsBundle =>
  ({
    zai: { zcodeJwtToken: "x" },
  }) as unknown as CredentialsBundle;

const anthropicOnlyCreds = (): CredentialsBundle =>
  ({
    anthropic: { accessToken: "x", refreshToken: "fixture-refresh", expiresAt: 4_000_000_000_000 },
  }) as unknown as CredentialsBundle;

beforeEach(() => {
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  setCredentialsLoaderForTests(codexAndAnthropicCreds);
});

afterEach(() => {
  setCredentialsLoaderForTests(null);
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
});

describe("availableModelListing", () => {
  it("orders providers by strongest model and lists the full catalog per provider", () => {
    const listing = availableModelListing();
    expect(listing.map((row) => row.provider)).toEqual(["anthropic", "codex"]);
    expect(listing.find((row) => row.provider === "codex")?.models.map((m) => m.id)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol-daybreak",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);
    expect(listing.find((row) => row.provider === "anthropic")?.models.map((m) => m.id)).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-4-8",
      "claude-opus-4-7",
      "claude-opus-4-6",
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]);
  });

  it("limits Disabled-mode listings to the active provider", () => {
    const listing = availableModelListing("anthropic");
    expect(listing.map((row) => row.provider)).toEqual(["anthropic"]);
    expect(listing.find((row) => row.provider === "anthropic")?.models.length).toBeGreaterThan(0);
  });

  it("lists catalog models beyond the ones that order the providers", () => {
    const listing = availableModelListing();
    const codexIds = listing.find((row) => row.provider === "codex")?.models.map((m) => m.id);
    expect(codexIds).toContain("gpt-6.1-terra");
  });

  it("lists a base model id once (glm-5-turbo)", () => {
    setCredentialsLoaderForTests(zaiOnlyCreds);
    const listing = availableModelListing();
    const zai = listing.find((row) => row.provider === "zai");
    expect(zai).toBeDefined();
    const turboHits = zai?.models.filter((m) => m.id === "glm-5-turbo") ?? [];
    expect(turboHits).toHaveLength(1);
  });

  it("omits a provider whose tracked quota is fully spent (100%)", () => {
    setRoutingUsage("codex", {
      trackingStatus: "tracked",
      utilizationPct: 100,
      resetsAtEpochMs: Date.now() + 60_000,
      balanceStatus: "unknown",
    });
    const listing = availableModelListing();
    expect(listing.map((row) => row.provider)).not.toContain("codex");
    expect(listing.map((row) => row.provider)).toContain("anthropic");
  });

  it("drops the whole Fable family when the Fable weekly window is exhausted", () => {
    setCredentialsLoaderForTests(anthropicOnlyCreds);
    const futureSeconds = Math.floor(Date.now() / 1000) + 86_400;
    setUsageLimits(
      { seven_day_fable: { utilization: 1, resetsAt: futureSeconds } },
      {
        status: "allowed",
        unifiedRateLimitFallbackAvailable: false,
        isOverageActive: false,
      },
    );
    const listing = availableModelListing();
    const anthropic = listing.find((row) => row.provider === "anthropic");
    expect(anthropic).toBeDefined();
    const ids = anthropic?.models.map((m) => m.id) ?? [];
    expect(ids).not.toContain("claude-fable-5-2");
    expect(ids).toContain("claude-opus-5-5");
  });
});
