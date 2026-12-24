import { beforeAll, describe, expect, it } from "bun:test";
import { pricingFor } from "@/engine/contract/pricing.ts";
import { defaultModelForProvider, findModel } from "@/engine/model/catalog.ts";
import {
  cheapestModel,
  shortTextRoute,
  strongestModel,
} from "@/engine/model/facts/cheapest-strongest.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";

beforeAll(() => {
  bootstrapLlmApiRegistry();
});

describe("each provider's cheapest and strongest model", () => {
  it("names models the provider runs", () => {
    for (const provider of PROVIDER_ID_VALUES) {
      for (const model of [cheapestModel(provider), strongestModel(provider)]) {
        if (model === undefined) continue;
        const known =
          findModel({ provider, model })?.provider === provider ||
          providers.get(provider).modelAvailable(model, null);
        expect(known, `${provider}/${model}`).toBe(true);
      }
    }
  });

  it("names Gemini 4 Hydrogen at low effort as Antigravity's cheapest and Gemini 4 Carbon as its strongest", () => {
    expect(cheapestModel("antigravity")).toBe("gemini-4-hydrogen-low");
    expect(strongestModel("antigravity")).toBe("gemini-4-carbon");
  });

  it("declares both or neither for a provider", () => {
    for (const provider of PROVIDER_ID_VALUES)
      expect(cheapestModel(provider) === undefined, provider).toBe(
        strongestModel(provider) === undefined,
      );
  });

  it("never prices the cheapest above the provider's default or the strongest", () => {
    for (const provider of PROVIDER_ID_VALUES) {
      const cheapest = cheapestModel(provider);
      if (cheapest === undefined) continue;
      const price = pricingFor(provider, cheapest);
      if (price === null) continue;
      for (const other of [defaultModelForProvider(provider), strongestModel(provider) ?? ""]) {
        const otherPrice = pricingFor(provider, other);
        if (otherPrice === null) continue;
        expect(price.outputPerM, `${provider}/${cheapest} vs ${other}`).toBeLessThanOrEqual(
          otherPrice.outputPerM,
        );
      }
    }
  });

  it("writes short text with the cheapest of the session's provider, else the session's own model", () => {
    expect(shortTextRoute({ provider: "codex", model: "gpt-6.1-sol" })).toEqual({
      provider: "codex",
      model: "gpt-6-luna",
    });
    expect(shortTextRoute({ provider: "openai", model: "fixture-custom" })).toEqual({
      provider: "openai",
      model: "fixture-custom",
    });
  });
});
