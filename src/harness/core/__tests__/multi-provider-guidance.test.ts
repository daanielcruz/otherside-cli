import { describe, expect, it } from "bun:test";
import type { LayerContext } from "@/harness/composer/injections.ts";
import { availableModelsLayer } from "@/harness/core/available-models-guidance.ts";
import { multiproviderGuidanceLayer } from "@/harness/core/session-guidance.ts";

const MULTI_PROVIDER_GUIDANCE =
  "Multi-provider orchestration is active in Default mode. Choose concrete provider/model pairs from # Available models for delegated Agent and Workflow calls; omit overrides to inherit the current route. A spawned agent can later move to another pair, keeping its conversation, through SendMessage `routing`. Explicit pins are literal: if unavailable, report the failure instead of substituting another route.";

function context(multiProvider: boolean): LayerContext {
  return {
    multiProvider,
    availableModels: [
      {
        provider: "anthropic",
        models: [{ id: "claude-opus-5-5", display: "Opus 5.5" }],
      },
      {
        provider: "codex",
        models: [{ id: "gpt-6.1-terra", display: "GPT-6.1 Terra" }],
      },
    ],
  } as unknown as LayerContext;
}

describe("Multi-provider prompt assembly boundaries", () => {
  it("uses the exact guidance with the all-provider catalog while on", () => {
    const ctx = context(true);
    expect(multiproviderGuidanceLayer.render(ctx)).toContain(MULTI_PROVIDER_GUIDANCE);
    const available = availableModelsLayer.render(ctx);
    expect(available).toContain("# Available models");
    expect(available).toContain("## anthropic");
    expect(available).toContain("## codex");
  });

  it("uses only the current-provider catalog while off", () => {
    const ctx = context(false);
    expect(multiproviderGuidanceLayer.render(ctx)).toBeNull();
    const available = availableModelsLayer.render({
      ...ctx,
      availableModels: [ctx.availableModels[0]!],
    });
    expect(available).toContain("# Available models");
    expect(available).toContain("model` override");
    expect(available).not.toContain("provider` + `model");
  });
});
