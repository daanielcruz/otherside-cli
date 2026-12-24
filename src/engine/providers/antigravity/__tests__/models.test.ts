import { describe, expect, it } from "bun:test";
import {
  findModel,
  findUniqueModel,
  offeredModelId,
  pickInitialModel,
  resolveModelId,
} from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { config, MODELS } from "../config.ts";
import { resolveAntigravityModel } from "../models.ts";

registerAllProviders();

describe("model catalog and request selection", () => {
  it("offers no Flash family and starts new sessions on Gemini 4 Hydrogen", () => {
    expect(MODELS.filter((model) => model.id.includes("flash"))).toEqual([]);
    expect(config.defaultModelId).toBe("gemini-4-hydrogen");
  });

  it("carries no Gemini 3.8 Flash, GPT-OSS or Claude 4.6 model", () => {
    const ids = MODELS.map((model) => model.id);
    for (const gone of [
      "gemini-3.8-flash",
      "gpt-oss-120b-medium",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
    ]) {
      expect(ids).not.toContain(gone);
    }
  });

  it("carries no Gemini 4 Argon model", () => {
    expect(MODELS.map((model) => model.id)).not.toContain("gemini-4-argon");
    expect(MODELS.some((model) => model.displayName.includes("Argon"))).toBe(false);
  });

  it("carries no retired Gemini model and no Gemini Pro", () => {
    const ids = MODELS.map((model) => model.id);
    for (const gone of ["gemini-3.7-flash", "gemini-3.6-flash", "gemini-3.1-pro", "gemini-pro"]) {
      expect(ids).not.toContain(gone);
    }
    expect(ids.filter((id) => id.includes("pro"))).toEqual([]);
  });

  it.each([
    "gemini-3.8-flash",
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.1-pro",
  ])("opens saved model %s on Gemini 4 Hydrogen", (model) => {
    const route = { provider: "antigravity" as const, model };
    expect(findModel(route)?.id).toBe("gemini-4-hydrogen");
    expect(findUniqueModel(model)?.id).toBe("gemini-4-hydrogen");
    expect(resolveModelId(route)).toBe("gemini-4-hydrogen");
    expect(offeredModelId(route)).toBe("gemini-4-hydrogen");
    expect(
      pickInitialModel({
        provider: "antigravity",
        savedDefaultProvider: "antigravity",
        savedDefaultModel: model,
      }),
    ).toBe("gemini-4-hydrogen");
  });

  it("opens saved model gemini-4-argon on Gemini 4 Carbon", () => {
    const model = "gemini-4-argon";
    const route = { provider: "antigravity" as const, model };
    expect(findModel(route)?.id).toBe("gemini-4-carbon");
    expect(findUniqueModel(model)?.provider).toBe("opencode-go");
    expect(resolveModelId(route)).toBe("gemini-4-carbon");
    expect(offeredModelId(route)).toBe("gemini-4-carbon");
    expect(
      pickInitialModel({
        provider: "antigravity",
        savedDefaultProvider: "antigravity",
        savedDefaultModel: model,
      }),
    ).toBe("gemini-4-carbon");
  });

  it.each([
    "gemini-pro",
    "gemini-pro-agent",
    "gemini-3.1-pro-high",
    "gemini-3.7-flash-low",
    "gemini-3.8-flash-low",
    "gemini-4-argon-low",
    "gemini-4-argon-medium",
    "gemini-4-argon-high",
    "gpt-oss-120b-medium",
    "claude-sonnet-4-6",
    "claude-opus-4-6-thinking",
  ])("opens saved model %s on the provider default", (model) => {
    expect(offeredModelId({ provider: "antigravity", model })).toBe("gemini-4-hydrogen");
  });

  it.each([
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
  ])("keeps all effort variants for %s", (model) => {
    for (const effort of ["low", "medium", "high"] as const) {
      expect(resolveAntigravityModel(model, effort).wireModel).toBe(`${model}-${effort}`);
      expect(resolveAntigravityModel(`${model}-${effort}`)).toEqual(
        resolveAntigravityModel(model, effort),
      );
    }
  });

  it("maps Gemini 4 Carbon efforts to its own keys with a 262144-token output cap and medium as default", () => {
    expect(resolveAntigravityModel("gemini-4-carbon")).toEqual({
      wireModel: "gemini-4-carbon-medium",
      maxOutputTokens: 262144,
      thinkingBudget: -1,
      thinkingLevel: "MEDIUM",
      modelEnum: "MODEL_PLACEHOLDER_M437",
      usedClaude: false,
    });
    expect(resolveAntigravityModel("gemini-4-carbon", "low")).toMatchObject({
      wireModel: "gemini-4-carbon-low",
      thinkingLevel: "LOW",
      modelEnum: "MODEL_PLACEHOLDER_M438",
    });
    expect(resolveAntigravityModel("gemini-4-carbon", "high")).toMatchObject({
      wireModel: "gemini-4-carbon-high",
      thinkingLevel: "HIGH",
      modelEnum: "MODEL_PLACEHOLDER_M427",
    });
  });

  it("lists Neon first, then Carbon, Helium and Hydrogen", () => {
    expect(
      MODELS.filter((model) => model.id.startsWith("gemini-")).map((model) => model.id),
    ).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen"]);
    expect(MODELS.find((model) => model.id === "gemini-helium")).toMatchObject({
      displayName: "Gemini Helium",
      contextWindow: 1_048_576,
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
    });
    expect(MODELS.find((model) => model.id === "gemini-4-hydrogen")).toMatchObject({
      displayName: "Gemini 4 Hydrogen",
      contextWindow: 1_048_576,
      supports1m: true,
      efforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "high",
    });
  });

  it.each([
    ["low", "LOW", "MODEL_PLACEHOLDER_M534"],
    ["medium", "MEDIUM", "MODEL_PLACEHOLDER_M533"],
    ["high", "HIGH", "MODEL_PLACEHOLDER_M532"],
    ["xhigh", 100, "MODEL_PLACEHOLDER_M535"],
  ] as const)("routes Neon at %s", (effort, thinkingLevel, modelEnum) => {
    const wireModel = `gemini-4-neon-${effort}`;
    const spec = resolveAntigravityModel("gemini-4-neon", effort);
    expect(spec).toMatchObject({ wireModel, thinkingLevel, modelEnum, maxOutputTokens: 262144 });
    expect(resolveAntigravityModel(wireModel)).toEqual(spec);
  });

  it.each([
    ["low", "LOW", "MODEL_PLACEHOLDER_M558"],
    ["medium", "MEDIUM", "MODEL_PLACEHOLDER_M557"],
    ["high", "HIGH", "MODEL_PLACEHOLDER_M556"],
    ["xhigh", 100, "MODEL_PLACEHOLDER_M559"],
  ] as const)("routes Helium at %s", (effort, thinkingLevel, modelEnum) => {
    const wireModel = `gemini-helium-${effort}`;
    const spec = resolveAntigravityModel("gemini-helium", effort);
    expect(spec).toMatchObject({ wireModel, thinkingLevel, modelEnum, maxOutputTokens: 65536 });
    expect(resolveAntigravityModel(wireModel)).toEqual(spec);
  });

  it("routes Helium at medium when no effort is given", () => {
    expect(resolveAntigravityModel("gemini-helium").wireModel).toBe("gemini-helium-medium");
  });

  it("maps Gemini 4 Hydrogen efforts to its own keys with a 65536-token output cap and medium as default", () => {
    expect(resolveAntigravityModel("gemini-4-hydrogen")).toEqual({
      wireModel: "gemini-4-hydrogen-medium",
      maxOutputTokens: 65536,
      thinkingBudget: -1,
      thinkingLevel: "MEDIUM",
      modelEnum: "MODEL_PLACEHOLDER_M526",
      usedClaude: false,
    });
    expect(resolveAntigravityModel("gemini-4-hydrogen", "low")).toMatchObject({
      wireModel: "gemini-4-hydrogen-low",
      thinkingLevel: "LOW",
      modelEnum: "MODEL_PLACEHOLDER_M527",
    });
    expect(resolveAntigravityModel("gemini-4-hydrogen", "xhigh")).toMatchObject({
      wireModel: "gemini-4-hydrogen-xhigh",
      thinkingLevel: 100,
      modelEnum: "MODEL_PLACEHOLDER_M528",
    });
    expect(resolveAntigravityModel("gemini-4-hydrogen", "high")).toMatchObject({
      wireModel: "gemini-4-hydrogen-high",
      thinkingLevel: "HIGH",
      modelEnum: "MODEL_PLACEHOLDER_M525",
    });
  });

  it("maps Claude Opus 5.5 and Sonnet 5.5 efforts to M400..M405 with 128K output and thinkingLevel", () => {
    expect(resolveAntigravityModel("claude-opus-5-5", "low")).toEqual({
      wireModel: "claude-opus-5-5-low",
      maxOutputTokens: 128000,
      thinkingBudget: -1,
      thinkingLevel: "LOW",
      modelEnum: "MODEL_PLACEHOLDER_M400",
      usedClaude: true,
    });
    expect(resolveAntigravityModel("claude-opus-5-5", "medium")).toEqual({
      wireModel: "claude-opus-5-5-medium",
      maxOutputTokens: 128000,
      thinkingBudget: -1,
      thinkingLevel: "MEDIUM",
      modelEnum: "MODEL_PLACEHOLDER_M401",
      usedClaude: true,
    });
    expect(resolveAntigravityModel("claude-opus-5-5")).toEqual({
      wireModel: "claude-opus-5-5-high",
      maxOutputTokens: 128000,
      thinkingBudget: -1,
      thinkingLevel: "HIGH",
      modelEnum: "MODEL_PLACEHOLDER_M402",
      usedClaude: true,
    });
    expect(resolveAntigravityModel("claude-sonnet-5-5", "low")).toEqual({
      wireModel: "claude-sonnet-5-5-low",
      maxOutputTokens: 128000,
      thinkingBudget: -1,
      thinkingLevel: "LOW",
      modelEnum: "MODEL_PLACEHOLDER_M403",
      usedClaude: true,
    });
    expect(resolveAntigravityModel("claude-sonnet-5-5", "medium")).toEqual({
      wireModel: "claude-sonnet-5-5-medium",
      maxOutputTokens: 128000,
      thinkingBudget: -1,
      thinkingLevel: "MEDIUM",
      modelEnum: "MODEL_PLACEHOLDER_M404",
      usedClaude: true,
    });
    expect(resolveAntigravityModel("claude-sonnet-5-5")).toEqual({
      wireModel: "claude-sonnet-5-5-high",
      maxOutputTokens: 128000,
      thinkingBudget: -1,
      thinkingLevel: "HIGH",
      modelEnum: "MODEL_PLACEHOLDER_M405",
      usedClaude: true,
    });
  });

  it.each([
    "gemini-3-flash",
    "gemini-3-flash-low",
    "gemini-3-flash-medium",
    "gemini-3.5-flash",
    "gemini-3.5-flash-low",
    "gemini-3.5-flash-medium",
    "gemini-3.5-flash-high",
    "gemini-3.7-flash-high",
    "gemini-3.1-pro-low",
    "gemini-3.8-flash-high",
    "gemini-4-argon-high",
    "gemini-4-argon-medium",
    "gemini-4-argon-low",
    "gpt-oss-120b-medium",
    "custom-model-fixture",
  ])("passes unregistered model %s through in the Gemini request shape", (model) => {
    expect(MODELS.some((entry) => entry.id === model)).toBe(false);
    expect(resolveAntigravityModel(model, "low")).toEqual({
      wireModel: model,
      maxOutputTokens: 65536,
      thinkingBudget: -1,
      thinkingLevel: "HIGH",
      modelEnum: "MODEL_PLACEHOLDER_M318",
      usedClaude: false,
    });
  });

  it.each([
    "claude-fixture-model",
    "claude-sonnet-4-6",
    "claude-opus-4-6-thinking",
  ])("passes unregistered Claude id %s through in the Claude request shape", (model) => {
    expect(MODELS.some((entry) => entry.id === model)).toBe(false);
    expect(resolveAntigravityModel(model)).toEqual({
      wireModel: model,
      maxOutputTokens: 64000,
      thinkingBudget: 1024,
      modelEnum: "MODEL_PLACEHOLDER_M35",
      usedClaude: true,
    });
  });
});
