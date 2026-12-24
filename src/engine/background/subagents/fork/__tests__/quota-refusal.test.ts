import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  setRoutingUsage,
  stopUsageSweepTimerForTests,
} from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import {
  inheritedRouteRefusal,
  resolveSubagentRoutingForDispatch,
  resolveToolModelOverride,
} from "../routing.ts";

registerAllProviders();

// Hermetic bundle: only anthropic and codex are credentialed.
const CODEX_AND_ANTHROPIC = (): CredentialsBundle =>
  ({
    codex: { accessToken: "x" },
    anthropic: { accessToken: "x", refreshToken: "fixture-refresh", expiresAt: 4_000_000_000_000 },
  }) as unknown as CredentialsBundle;

function parentContext(): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-haiku-5-5",
    effort: null,
    permissionMode: "default",
    multiProvider: false,
  } as RequestContext;
}

function blockAnthropicQuota(): void {
  setRoutingUsage("anthropic", {
    trackingStatus: "tracked",
    utilizationPct: 100,
    resetsAtEpochMs: Date.now() + 3_600_000,
    balanceStatus: "unknown",
  });
}

const TEST_DEF: Parameters<typeof resolveSubagentRoutingForDispatch>[1] = {
  id: "test-agent",
  name: "Test Agent",
  description: "Test definition",
  body: "Test body",
  tools: null,
  disallowedTools: null,
  model: {},
  background: false,
  scope: "builtin",
};

const BASE_INVOCATION: Parameters<typeof resolveSubagentRoutingForDispatch>[2] = {
  subagentType: "test-agent",
  prompt: "Test prompt",
};

beforeEach(() => {
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  setCredentialsLoaderForTests(CODEX_AND_ANTHROPIC);
});

afterEach(() => {
  setCredentialsLoaderForTests(null);
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  stopUsageSweepTimerForTests();
});

describe("quota refusal for inherited provider routes", () => {
  it("refuses a launch with no routing overrides when the parent provider is exhausted", async () => {
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      utilizationPct: 40,
      balanceStatus: "exhausted",
    });
    const result = await resolveSubagentRoutingForDispatch(
      parentContext(),
      TEST_DEF,
      BASE_INVOCATION,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("QuotaExhaustedError");
      expect(result.error).toContain("anthropic");
    }
  });

  it("refuses a same-provider model override when the provider is exhausted", async () => {
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      utilizationPct: 40,
      balanceStatus: "exhausted",
    });
    const context = {
      ...parentContext(),
      multiProvider: false,
    };
    const result = await resolveSubagentRoutingForDispatch(context, TEST_DEF, {
      ...BASE_INVOCATION,
      modelOverride: context.model,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("QuotaExhaustedError");
      expect(result.error).toContain("anthropic");
    }
  });

  it("quota remedies name only routes legal to each orchestration mode", () => {
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      utilizationPct: 40,
      balanceStatus: "exhausted",
    });

    const disabled = resolveToolModelOverride(
      { ...parentContext(), multiProvider: false },
      "claude-haiku-5-5",
    );
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) {
      expect(disabled.error).toContain("current provider");
      expect(disabled.error).not.toContain("provider/model");
    }

    const defaultMode = resolveToolModelOverride(
      { ...parentContext(), multiProvider: true },
      "claude-haiku-5-5",
    );
    expect(defaultMode.ok).toBe(false);
    if (!defaultMode.ok) {
      expect(defaultMode.error).toContain("Pin another provider/model");
    }
  });

  it("re-admits the same inherited dispatch immediately after recovery", async () => {
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      utilizationPct: 40,
      balanceStatus: "exhausted",
    });
    const context = parentContext();
    const refused = await resolveSubagentRoutingForDispatch(context, TEST_DEF, BASE_INVOCATION);
    expect(refused.ok).toBe(false);

    clearRoutingUsage();
    setRoutingUsage("anthropic", {
      trackingStatus: "tracked",
      utilizationPct: 10,
      balanceStatus: "available",
    });
    const recovered = await resolveSubagentRoutingForDispatch(context, TEST_DEF, BASE_INVOCATION);
    expect(recovered.ok).toBe(true);
  });
});

// The gate is asserted through its own helper rather than through `dispatchFork`:
// sibling test files replace `fork/spawn.ts` process-wide (bun's `mock.module` is
// not file-scoped), so a dispatch-level assertion would test whichever module won.
describe("inherited launches", () => {
  it("refuses a launch that would ride an exhausted parent route", () => {
    const ctx = parentContext();
    expect(inheritedRouteRefusal(ctx)).toBeNull();

    blockAnthropicQuota();
    expect(inheritedRouteRefusal(ctx)).toContain("QuotaExhaustedError");

    clearRoutingUsage();
    expect(inheritedRouteRefusal(ctx)).toBeNull();
  });

  it("names the routing the caller's orchestration mode actually allows", () => {
    blockAnthropicQuota();

    expect(inheritedRouteRefusal({ ...parentContext(), multiProvider: false })).toContain(
      "another model from the current provider",
    );
    expect(inheritedRouteRefusal({ ...parentContext(), multiProvider: true })).toContain(
      "Pin another provider/model",
    );
  });
});
