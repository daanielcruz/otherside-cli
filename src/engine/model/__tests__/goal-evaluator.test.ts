import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { registerRuntimeModel, resetRuntimeModelsForTests } from "@/engine/model/catalog.ts";
import { shortTextRoute } from "@/engine/model/facts/cheapest-strongest.ts";
import { goalEvaluatorRoute } from "@/engine/model/facts/goal-evaluator.ts";
import { setVerifiedRoutes } from "@/engine/providers/aws-bedrock/routes.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { setVerifiedGoogleCloudRoutes } from "@/engine/providers/google-cloud/routes.ts";

beforeAll(() => {
  bootstrapLlmApiRegistry();
});

afterEach(() => {
  resetRuntimeModelsForTests();
  setVerifiedRoutes(null);
  setVerifiedGoogleCloudRoutes(null);
});

describe("the goal evaluator route", () => {
  it("is the provider's dedicated cheap model, asked for no effort", () => {
    expect(goalEvaluatorRoute({ provider: "anthropic", model: "claude-opus-5-5" })).toEqual({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      effort: null,
    });
  });

  it("is Codex's cheap model at high effort", () => {
    expect(goalEvaluatorRoute({ provider: "codex", model: "gpt-6.2-sol" })).toEqual({
      provider: "codex",
      model: "gpt-6-luna",
      effort: "high",
    });
  });

  it("is Grok 4.7 at low effort on xAI, whatever the session runs", () => {
    expect(goalEvaluatorRoute({ provider: "xai", model: "grok-4.6" })).toEqual({
      provider: "xai",
      model: "grok-4.7",
      effort: "low",
    });
  });

  it("is the session's own model at low effort on a provider with no cheap model", () => {
    registerRuntimeModel({
      id: "fixture-custom",
      displayName: "Fixture Custom",
      contextWindow: 200_000,
      provider: "openai",
      efforts: ["low", "high"],
      defaultEffort: "high",
    });
    expect(goalEvaluatorRoute({ provider: "openai", model: "fixture-custom" })).toEqual({
      provider: "openai",
      model: "fixture-custom",
      effort: "low",
    });
  });

  it("asks for no effort from a model without effort control", () => {
    registerRuntimeModel({
      id: "fixture-plain",
      displayName: "Fixture Plain",
      contextWindow: 200_000,
      provider: "openai",
      efforts: [],
      defaultEffort: null,
    });
    expect(goalEvaluatorRoute({ provider: "openai", model: "fixture-plain" })).toEqual({
      provider: "openai",
      model: "fixture-plain",
      effort: null,
    });
  });

  it("asks for the lowest effort a model lists when it has no low", () => {
    registerRuntimeModel({
      id: "fixture-reasoner",
      displayName: "Fixture Reasoner",
      contextWindow: 200_000,
      provider: "openai",
      efforts: ["high", "medium"],
      defaultEffort: "high",
    });
    expect(goalEvaluatorRoute({ provider: "openai", model: "fixture-reasoner" })).toEqual({
      provider: "openai",
      model: "fixture-reasoner",
      effort: "medium",
    });
  });

  it("uses Amazon Ergo on AWS Bedrock and Gemini 3.5 Flash on Google Cloud when verified, falling back to the session model", () => {
    setVerifiedRoutes([
      {
        id: "global.amazon.ergo-1.0",
        displayName: "Amazon Ergo 1.0",
        family: "openai",
        contextWindow: 200_000,
        autoCompactTokenLimit: 180_000,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: "global.anthropic.claude-opus-4-6-v1",
        displayName: "Anthropic Claude Opus 4.6",
        family: "anthropic",
        contextWindow: 1_000_000,
        autoCompactTokenLimit: 967_000,
        efforts: ["low", "medium", "high", "max"],
        defaultEffort: "high",
      },
    ]);
    expect(
      goalEvaluatorRoute({ provider: "aws-bedrock", model: "global.anthropic.claude-opus-4-6-v1" }),
    ).toEqual({
      provider: "aws-bedrock",
      model: "global.amazon.ergo-1.0",
      effort: null,
    });

    setVerifiedGoogleCloudRoutes([
      {
        id: "gemini-3.5-flash",
        displayName: "Google Gemini 3.5 Flash",
        publisher: "google",
        protocol: "google",
        contextWindow: 1_048_576,
        autoCompactTokenLimit: 1_015_576,
        supportsPdf: true,
        efforts: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "muse-wonder-1.0",
        displayName: "Meta Muse Wonder 1.0",
        publisher: "meta",
        protocol: "meta",
        contextWindow: 1_048_576,
        autoCompactTokenLimit: 1_015_576,
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
    ]);
    expect(goalEvaluatorRoute({ provider: "google-cloud", model: "muse-wonder-1.0" })).toEqual({
      provider: "google-cloud",
      model: "gemini-3.5-flash",
      effort: "low",
    });

    setVerifiedRoutes(null);
    setVerifiedGoogleCloudRoutes(null);
    expect(goalEvaluatorRoute({ provider: "aws-bedrock", model: "claude-opus-4-6" })).toEqual({
      provider: "aws-bedrock",
      model: "claude-opus-4-6",
      effort: "low",
    });
  });

  it("leaves the route of other short text alone", () => {
    expect(shortTextRoute({ provider: "xai", model: "grok-4.7" })).toEqual({
      provider: "xai",
      model: "grok-composer-2.5-fast",
    });
  });
});
