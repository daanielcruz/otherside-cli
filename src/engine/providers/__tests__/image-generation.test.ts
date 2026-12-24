import { describe, expect, it } from "bun:test";
import {
  generateImageWithProvider,
  generatorDrawsTransparency,
  IMAGE_GENERATION_DEADLINE_MS,
  ImageGenerationCancelledError,
  type ImageGenerationRequest,
  type ImageGenerationResult,
  ImageGenerationTimeoutError,
  imageGeneratorEntitlementHint,
  imageGeneratorLabel,
  resolveImageGeneratorProvider,
  withGenerationDeadline,
} from "@/engine/providers/image-generation.ts";
import { DEFAULT_CONFIG, normalizeConfig } from "@/kernel/config/config.ts";
import { IMAGE_GENERATOR_PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";

describe("image generator selection", () => {
  it("uses a native generator by default when no selection is configured", () => {
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "codex")).toBe("codex");
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "xai")).toBe("xai");
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "antigravity")).toBe("antigravity");
  });

  it("gives providers whose generator must be chosen no default", () => {
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "minimax")).toBeNull();
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "zai")).toBeNull();
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "anthropic")).toBeNull();
    expect(resolveImageGeneratorProvider(DEFAULT_CONFIG, "deepseek")).toBeNull();
  });

  it("uses explicit selections only for turns without a native generator", () => {
    for (const provider of ["codex", "xai", "antigravity"] as const) {
      for (const chosen of IMAGE_GENERATOR_PROVIDER_ID_VALUES) {
        expect(
          resolveImageGeneratorProvider({ ...DEFAULT_CONFIG, imageGenProvider: chosen }, provider),
        ).toBe(provider);
        expect(
          resolveImageGeneratorProvider(
            { ...DEFAULT_CONFIG, jobs: { imageGeneration: [chosen] } },
            provider,
          ),
        ).toBe(provider);
      }
    }
    expect(
      resolveImageGeneratorProvider({ ...DEFAULT_CONFIG, imageGenProvider: "xai" }, "anthropic"),
    ).toBe("xai");
    expect(
      resolveImageGeneratorProvider({ ...DEFAULT_CONFIG, imageGenProvider: "zai" }, "anthropic"),
    ).toBe("zai");
    expect(
      resolveImageGeneratorProvider({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" }, "minimax"),
    ).toBe("minimax");
  });

  it("turns image generation off for every turn provider", () => {
    for (const turnProvider of ["codex", "xai", "antigravity", "minimax", "zai", "anthropic"]) {
      expect(
        resolveImageGeneratorProvider({ ...DEFAULT_CONFIG, imageGenProvider: "off" }, turnProvider),
      ).toBeNull();
    }
  });

  it("labels every generator", () => {
    expect(IMAGE_GENERATOR_PROVIDER_ID_VALUES.map(imageGeneratorLabel)).toEqual([
      "Codex",
      "Grok",
      "Gemini",
      "MiniMax",
      "Z.AI",
    ]);
  });

  it("allows transparency requests only for generators with supporting models", () => {
    expect(IMAGE_GENERATOR_PROVIDER_ID_VALUES.filter(generatorDrawsTransparency)).toEqual([
      "codex",
      "antigravity",
    ]);
  });

  it("names the entitlement the login cannot show only for an account refusal", () => {
    expect(imageGeneratorEntitlementHint("minimax", "model_unavailable")).toContain("image-01");
    expect(imageGeneratorEntitlementHint("zai", "billing")).toContain("GLM Coding Plan");
    expect(imageGeneratorEntitlementHint("zai", "transient")).toBeUndefined();
    expect(imageGeneratorEntitlementHint("codex", "auth")).toBeUndefined();
  });

  it("migrates the legacy image toggle and drops invalid selections", () => {
    expect(normalizeConfig({ imageGen: true } as never).imageGenProvider).toBe("codex");
    expect(normalizeConfig({ imageGen: false } as never).imageGenProvider).toBeUndefined();
    expect(
      normalizeConfig({ imageGen: true, imageGenProvider: "xai" } as never).imageGenProvider,
    ).toBe("xai");
    expect(normalizeConfig({ imageGenProvider: "minimax" } as never).imageGenProvider).toBe(
      "minimax",
    );
    expect(normalizeConfig({ imageGenProvider: "zai" } as never).imageGenProvider).toBe("zai");
    expect(normalizeConfig({ imageGenProvider: "auto" } as never).imageGenProvider).toBeUndefined();
    expect(
      normalizeConfig({ imageGenProvider: "invalid" } as never).imageGenProvider,
    ).toBeUndefined();
    expect(normalizeConfig({ voiceProvider: "anthropic" } as never).voiceProvider).toBe(
      "anthropic",
    );
    expect(normalizeConfig({ voiceProvider: "auto" } as never).voiceProvider).toBeUndefined();
  });
});

/** A generator that answers only when its request is ended. */
function hangingGenerator(seen: AbortSignal[]) {
  return (request: ImageGenerationRequest): Promise<ImageGenerationResult> =>
    new Promise((_resolve, reject) => {
      const signal = request.abortSignal;
      if (signal) seen.push(signal);
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
}

describe("generation deadline", () => {
  it("ends a generation that outlives the deadline as a timeout, not a cancellation", async () => {
    const seen: AbortSignal[] = [];

    const failure = await withGenerationDeadline({
      provider: "xai",
      request: { prompt: "slow" },
      generate: hangingGenerator(seen),
      deadlineMs: 20,
    }).catch((error) => error);

    expect(failure).toBeInstanceOf(ImageGenerationTimeoutError);
    expect(failure).not.toBeInstanceOf(ImageGenerationCancelledError);
    expect(failure.message).toBe("Grok returned no image within the 0-second generation deadline");
    expect(seen[0]?.aborted).toBe(true);
  });

  it("reports the user's stop as a cancellation even with time left", async () => {
    const seen: AbortSignal[] = [];
    const controller = new AbortController();
    const pending = withGenerationDeadline({
      provider: "codex",
      request: { prompt: "stop me", abortSignal: controller.signal },
      generate: hangingGenerator(seen),
      deadlineMs: 60_000,
    });

    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(ImageGenerationCancelledError);
    expect(seen[0]?.aborted).toBe(true);
  });

  it("gives every generator five minutes", () => {
    expect(IMAGE_GENERATION_DEADLINE_MS).toBe(300_000);
    expect(new ImageGenerationTimeoutError("zai", IMAGE_GENERATION_DEADLINE_MS).message).toBe(
      "Z.AI returned no image within the 300-second generation deadline",
    );
  });

  it("starts nothing when the user already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      generateImageWithProvider("codex", { prompt: "never", abortSignal: controller.signal }),
    ).rejects.toBeInstanceOf(ImageGenerationCancelledError);
  });

  it("passes a generator's own failure through untouched", async () => {
    const own = new Error("generator broke");

    await expect(
      withGenerationDeadline({
        provider: "antigravity",
        request: { prompt: "broken" },
        generate: () => Promise.reject(own),
        deadlineMs: 60_000,
      }),
    ).rejects.toBe(own);
  });
});
