import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  CATALOG,
  defaultEffortForModel,
  defaultModelForProvider,
  findFamilyMatch,
  findModel,
  findUniqueModel,
  type ModelEntry,
  modelsForProvider,
  registerRuntimeModel,
  resetRuntimeModelsForTests,
  settleEffortForModel,
} from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { resetQuotaRefreshMetaForTests } from "@/engine/providers/quota-refresh.ts";
import { clearRoutingUsage, clearUsageLimits } from "@/engine/session/usage/limits.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import { applyScopedQuotaWarnings } from "@/engine/session/usage/quota-warning.ts";

// CLI model inputs may infer a provider only when the catalog has one owner.
beforeAll(() => registerAllProviders());
// A sign-in an earlier file left remembered reads as an account change here,
// and the first quota read after one drops what was just observed.
beforeEach(() => resetQuotaRefreshMetaForTests());
afterEach(() => {
  resetRuntimeModelsForTests();
  clearRoutingUsage();
  clearUsageLimits();
});

describe("model catalog", () => {
  it("defines an auto-compact limit for every built-in model", () => {
    const missing = CATALOG()
      .filter((model) => model.autoCompactTokenLimit === undefined)
      .map((model) => `${model.provider}:${model.id}`);
    expect(missing).toEqual([]);
  });

  it("lists the Anthropic models strongest first", () => {
    expect(modelsForProvider("anthropic").map((model) => model.id)).toEqual([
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
    expect(findModel({ provider: "anthropic", model: "claude-opus-5-6" })).toMatchObject({
      displayName: "Opus 5.6",
      contextWindow: 1_000_000,
      autoCompactTokenLimit: 967_000,
      supports1m: true,
      supportsPdf: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
    });
    expect(findModel({ provider: "anthropic", model: "claude-fable-5-2" })).toMatchObject({
      displayName: "Fable 5.2",
      contextWindow: 1_000_000,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
    });
    expect(findModel({ provider: "anthropic", model: "claude-opus-5-5" })).toMatchObject({
      displayName: "Opus 5.5",
      contextWindow: 1_000_000,
      autoCompactTokenLimit: 967_000,
      supports1m: true,
      supportsPdf: true,
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
    });
    expect(defaultModelForProvider("anthropic")).toBe("claude-opus-5-6");
  });

  it("exposes Opus 4.8 and 4.7 with every effort and their own defaults", () => {
    for (const [id, displayName, defaultEffort] of [
      ["claude-opus-4-8", "Opus 4.8", "high"],
      ["claude-opus-4-7", "Opus 4.7", "xhigh"],
    ] as const) {
      expect(findModel({ provider: "anthropic", model: id })).toMatchObject({
        id,
        provider: "anthropic",
        displayName,
        contextWindow: 1_000_000,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort,
      });
      expect(defaultEffortForModel({ provider: "anthropic", model: id })).toBe(defaultEffort);
    }
  });

  it("exposes Opus 4.6 with its own Anthropic route and supported efforts", () => {
    expect(findModel({ provider: "anthropic", model: "claude-opus-4-6" })).toMatchObject({
      id: "claude-opus-4-6",
      provider: "anthropic",
      displayName: "Opus 4.6",
      contextWindow: 1_000_000,
      autoCompactTokenLimit: 967_000,
      supports1m: true,
      supportsPdf: true,
      efforts: ["low", "medium", "high", "max"],
      defaultEffort: "high",
    });
    expect(defaultEffortForModel({ provider: "anthropic", model: "claude-opus-4-6" })).toBe("high");
    expect(defaultModelForProvider("anthropic")).toBe("claude-opus-5-6");
  });

  it("defaults Codex to Astra 6.3 and each Codex model to its own effort", () => {
    const models = modelsForProvider("codex");
    expect(models.length).toBeGreaterThan(0);
    for (const model of models) {
      expect(defaultEffortForModel({ provider: "codex", model: model.id })).toBe(
        model.id === "gpt-6.3-astra" ? "medium" : "high",
      );
    }
    expect(defaultEffortForModel({ provider: "codex", model: "gpt-custom" })).toBe("high");
    expect(defaultModelForProvider("codex")).toBe("gpt-6.3-astra");
  });

  it("keeps an explicit effort-less default instead of the provider fallback", () => {
    expect(defaultEffortForModel({ provider: "xai", model: "grok-composer-2.5-fast" })).toBeNull();
    expect(defaultEffortForModel({ provider: "anthropic", model: "claude-opus-5-5" })).toBe("high");
    expect(defaultEffortForModel({ provider: "anthropic", model: "not-in-the-catalog" })).toBe(
      "high",
    );
  });

  it("exposes the Kimi Code roster with K3 as the default", () => {
    expect(modelsForProvider("kimi").map((model) => model.id)).toEqual([
      "k3",
      "kimi-for-coding",
      "kimi-for-coding-highspeed",
    ]);
    expect(findModel({ provider: "kimi", model: "k3" })).toMatchObject({
      displayName: "Kimi K3",
      contextWindow: 1_048_576,
      autoCompactTokenLimit: 1_015_576,
      efforts: ["low", "high", "max"],
      defaultEffort: "max",
    });
    expect(defaultModelForProvider("kimi")).toBe("k3");
  });

  it("resolves unique CLI model inputs to their provider", () => {
    expect(findUniqueModel("minimax-m2.7")?.provider).toBe("minimax");
    expect(findUniqueModel("deepseek-v4-flash")?.provider).toBe("deepseek");
    expect(findUniqueModel("kimi-k3.1-pro")?.provider).toBe("opencode-go");
    expect(findUniqueModel("deepseek-v4-pro")).toBeUndefined();
  });

  it("resolves a Claude id only Anthropic offers to the Anthropic route", () => {
    expect(findUniqueModel("claude-opus-4-8")?.provider).toBe("anthropic");
  });

  it("keeps shared Claude routes distinct across providers", () => {
    expect(findUniqueModel("claude-opus-5-5")).toBeUndefined();
    expect(findUniqueModel("claude-fable-5-2")).toBeUndefined();
    expect(findUniqueModel("claude-sonnet-5-5")).toBeUndefined();
    expect(findUniqueModel("claude-haiku-5-5")).toBeUndefined();
    expect(findModel({ provider: "anthropic", model: "claude-opus-5-5" })?.provider).toBe(
      "anthropic",
    );
    expect(findModel({ provider: "anthropic", model: "claude-fable-5-2" })?.provider).toBe(
      "anthropic",
    );
    expect(findModel({ provider: "antigravity", model: "claude-opus-5-5" })?.provider).toBe(
      "antigravity",
    );
    expect(findModel({ provider: "antigravity", model: "claude-sonnet-5-5" })?.provider).toBe(
      "antigravity",
    );
    expect(findModel({ provider: "google-cloud", model: "claude-fable-5-2" })?.provider).toBe(
      "google-cloud",
    );
    expect(findModel({ provider: "google-cloud", model: "claude-haiku-5-5" })?.provider).toBe(
      "google-cloud",
    );
  });

  it("rejects an unqualified model owned by multiple providers", () => {
    registerRuntimeModel({
      id: "shared-model",
      displayName: "Shared Anthropic model",
      contextWindow: 100_000,
      provider: "anthropic",
      efforts: [],
      defaultEffort: null,
    });
    registerRuntimeModel({
      id: "shared-model",
      displayName: "Shared Codex model",
      contextWindow: 200_000,
      provider: "codex",
      efforts: [],
      defaultEffort: null,
    });

    expect(findUniqueModel("shared-model")).toBeUndefined();
    expect(findModel({ provider: "anthropic", model: "shared-model" })?.contextWindow).toBe(
      100_000,
    );
    expect(findModel({ provider: "codex", model: "shared-model" })?.contextWindow).toBe(200_000);
  });

  it("returns undefined for an unknown model id", () => {
    expect(findUniqueModel("totally-not-a-model-xyz")).toBeUndefined();
  });

  it("resolves only unambiguous family shorthands inside one provider route", () => {
    expect(findModel({ provider: "anthropic", model: "opus" })).toBeUndefined();
    expect(findModel({ provider: "anthropic", model: "fable" })?.id).toBe("claude-fable-5-2");
    expect(findModel({ provider: "anthropic", model: "mythos" })?.id).toBe("claude-mythos-5-2");
    expect(findModel({ provider: "anthropic", model: "sonnet" })).toBeUndefined();
    expect(findModel({ provider: "anthropic", model: "haiku" })?.id).toBe("claude-haiku-5-5");
  });

  it("never infers a provider from a bare family shorthand", () => {
    expect(findUniqueModel("sonnet")).toBeUndefined();
  });

  it("resolves display names even while the route is quota-blocked", () => {
    applyScopedQuotaWarnings("anthropic", [
      {
        scopeKey: "session",
        displayLabel: "Session",
        applicability: { type: "global" },
        label: "Session",
        utilization: 100,
        resetsAt: null,
        trackingStatus: "tracked",
      },
    ]);
    expect(providerRouteability("anthropic", undefined, "claude-haiku-5-5").usable).toBe(false);
    // Display resolution never consults quota/availability state.
    expect(findModel({ provider: "anthropic", model: "claude-haiku-5-5" })?.displayName).toBe(
      "Haiku 5.5",
    );
  });
});

describe("findFamilyMatch", () => {
  const build = (id: string): ModelEntry => ({
    id,
    displayName: id,
    contextWindow: 100_000,
    provider: "anthropic",
    efforts: [],
    defaultEffort: null,
  });

  it("resolves a bare family name naming exactly one model", () => {
    const catalog = [build("claude-sonnet-5"), build("claude-haiku-5-5")];
    expect(findFamilyMatch(catalog, "sonnet")?.id).toBe("claude-sonnet-5");
  });

  it("matches a family name sitting mid-id, ahead of a trailing suffix", () => {
    const catalog = [build("claude-opus-4-6-thinking")];
    expect(findFamilyMatch(catalog, "opus")?.id).toBe("claude-opus-4-6-thinking");
  });

  it("fails when two models in the catalog share the family name", () => {
    const catalog = [build("claude-opus-4-6-thinking"), build("claude-opus-5-5")];
    expect(findFamilyMatch(catalog, "opus")).toBeUndefined();
  });

  it("never matches when the base still carries a digit", () => {
    // Without the digit guard this would uniquely match via the mid-id check.
    const catalog = [build("claude-opus-4-6-thinking")];
    expect(findFamilyMatch(catalog, "opus-4")).toBeUndefined();
  });

  it("returns undefined for an empty catalog slice", () => {
    expect(findFamilyMatch([], "sonnet")).toBeUndefined();
  });
});

describe("settleEffortForModel", () => {
  it("clamps unsupported effort levels down to the nearest lower supported level", () => {
    expect(
      settleEffortForModel({ provider: "google-cloud", model: "muse-wonder-1.0" }, "max"),
    ).toBe("xhigh");
    expect(
      settleEffortForModel({ provider: "google-cloud", model: "gemini-4-carbon" }, "max"),
    ).toBe("high");
    expect(settleEffortForModel({ provider: "anthropic", model: "claude-opus-4-6" }, "xhigh")).toBe(
      "high",
    );
    expect(settleEffortForModel({ provider: "aws-bedrock", model: "zai.glm-5.4" }, "medium")).toBe(
      "low",
    );
    expect(
      settleEffortForModel({ provider: "xai", model: "grok-composer-2.5-fast" }, "max"),
    ).toBeNull();
  });
});
