import { describe, expect, it } from "bun:test";
import {
  defaultModelForProvider,
  findModel,
  findUniqueModel,
  offeredModelId,
  pickInitialModel,
  resolveModelId,
} from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { codexAccessProgram, codexServiceModel, MODELS } from "../models.ts";

registerAllProviders();

describe("Codex static model catalog", () => {
  it("matches the manually captured offline catalog", () => {
    expect(MODELS).toEqual([
      {
        id: "gpt-6.3-astra",
        displayName: "GPT-6.3 Astra",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        augment: { useResponsesLite: true, serviceTiers: ["priority"], defaultVerbosity: "low" },
      },
      {
        id: "gpt-6.2-sol",
        displayName: "GPT-6.2 Sol",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: { useResponsesLite: true, serviceTiers: ["priority"], defaultVerbosity: "low" },
      },
      {
        id: "gpt-6.2-astra",
        displayName: "GPT-6.2 Astra",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: { useResponsesLite: true, serviceTiers: ["priority"], defaultVerbosity: "low" },
      },
      {
        id: "gpt-6.1-sol",
        displayName: "GPT-6.1 Sol",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: {
          useResponsesLite: true,
          serviceTiers: ["priority"],
          defaultVerbosity: "low",
        },
      },
      {
        id: "gpt-6-astra",
        displayName: "GPT-6 Astra",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: {
          useResponsesLite: true,
          serviceTiers: ["priority"],
          defaultVerbosity: "low",
        },
      },
      {
        id: "gpt-6-sol-daybreak",
        aliases: ["gpt-daybreak-blue-latest"],
        displayName: "GPT-6 Sol Daybreak",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: {
          useResponsesLite: true,
          serviceTiers: ["priority"],
          defaultVerbosity: "low",
          serviceModel: "gpt-6-sol",
          accessProgram: "daybreak_blue",
        },
      },
      {
        id: "gpt-6.1-terra",
        aliases: ["gpt-5.6-terra"],
        displayName: "GPT-6.1 Terra",
        contextWindow: 872_000,
        autoCompactTokenLimit: 784_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: {
          useResponsesLite: true,
          serviceTiers: ["priority"],
          defaultVerbosity: "low",
        },
      },
      {
        id: "gpt-6-luna",
        displayName: "GPT-6 Luna",
        contextWindow: 372_000,
        autoCompactTokenLimit: 334_800,
        provider: "codex",
        supportsPdf: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        augment: {
          useResponsesLite: true,
          serviceTiers: ["priority"],
          defaultVerbosity: "low",
        },
      },
    ]);
  });

  it.each([
    "gpt-6.1-terra",
    "gpt-6.1-sol",
    "gpt-6-astra",
  ])("keeps the owner-chosen 872K window for %s", (id) => {
    expect(MODELS.find((model) => model.id === id)).toMatchObject({
      contextWindow: 872_000,
      autoCompactTokenLimit: 784_800,
    });
  });

  it("keeps Luna at its owner-chosen 372K window", () => {
    expect(MODELS.find((model) => model.id === "gpt-6-luna")).toMatchObject({
      contextWindow: 372_000,
      autoCompactTokenLimit: 334_800,
    });
  });

  it("starts Codex on Astra 6.3 unless a model was saved for Codex", () => {
    const defaults = { provider: "codex", savedDefaultProvider: "codex" } as const;
    expect(pickInitialModel({ ...defaults, savedDefaultModel: "" })).toBe("gpt-6.3-astra");
    expect(pickInitialModel({ ...defaults, savedDefaultModel: "gpt-6.2-astra" })).toBe(
      "gpt-6.2-astra",
    );
  });

  it.each([
    "gpt-5.6-terra",
    "gpt-5.6-terra[1m]",
  ])("resolves saved model %s to Terra 6.1 without changing the provider default", (model) => {
    const route = { provider: "codex" as const, model };
    expect(findModel(route)?.id).toBe("gpt-6.1-terra");
    expect(findUniqueModel(model)?.id).toBe("gpt-6.1-terra");
    expect(resolveModelId(route)).toBe("gpt-6.1-terra");
    expect(offeredModelId(route)).toBe("gpt-6.1-terra");
    expect(
      pickInitialModel({
        provider: "codex",
        savedDefaultProvider: "codex",
        savedDefaultModel: model,
      }),
    ).toBe("gpt-6.1-terra");
    expect(findModel({ provider: "anthropic", model })).toBeUndefined();
    expect(defaultModelForProvider("codex")).toBe("gpt-6.3-astra");
  });

  it("resolves a saved Daybreak alias to Sol under the Daybreak program", () => {
    const route = { provider: "codex" as const, model: "gpt-daybreak-blue-latest" };
    expect(findModel(route)?.id).toBe("gpt-6-sol-daybreak");
    expect(resolveModelId(route)).toBe("gpt-6-sol-daybreak");
    expect(codexServiceModel("gpt-daybreak-blue-latest")).toBe("gpt-6-sol");
    expect(codexAccessProgram("gpt-daybreak-blue-latest")).toBe("daybreak_blue");
  });

  it("requests the standard program on every other roster model and none outside it", () => {
    for (const model of MODELS.filter((entry) => entry.id !== "gpt-6-sol-daybreak")) {
      expect(codexServiceModel(model.id)).toBe(model.id);
      expect(codexAccessProgram(model.id)).toBe("standard");
    }
    expect(codexServiceModel("gpt-unlisted")).toBe("gpt-unlisted");
    expect(codexAccessProgram("gpt-unlisted")).toBeUndefined();
  });

  it("carries no model the Codex roster has retired or dropped", () => {
    const ids = MODELS.map((model) => model.id);
    for (const gone of [
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.3-codex-spark",
    ]) {
      expect(ids).not.toContain(gone);
    }
  });
});
