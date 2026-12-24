import { describe, expect, it } from "bun:test";
import { resolveVoiceProvider, voiceProviderLabel } from "@/engine/voice/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";

describe("voice provider routing", () => {
  it("lets an explicit selection override a native current provider", () => {
    expect(resolveVoiceProvider({ ...DEFAULT_CONFIG, voiceProvider: "xai" }, "anthropic")).toBe(
      "xai",
    );
    expect(resolveVoiceProvider({ ...DEFAULT_CONFIG, voiceProvider: "off" }, "codex")).toBeNull();
    expect(resolveVoiceProvider(DEFAULT_CONFIG, "anthropic")).toBe("anthropic");
    expect(resolveVoiceProvider(DEFAULT_CONFIG, "codex")).toBe("codex");
  });

  it("uses only explicit selection for non-native providers", () => {
    expect(resolveVoiceProvider(DEFAULT_CONFIG, "deepseek")).toBeNull();
    expect(
      resolveVoiceProvider({ ...DEFAULT_CONFIG, voiceProvider: "off" }, "deepseek"),
    ).toBeNull();
    expect(
      resolveVoiceProvider({ ...DEFAULT_CONFIG, voiceProvider: "anthropic" }, "deepseek"),
    ).toBe("anthropic");
    expect(voiceProviderLabel("anthropic")).toBe("Anthropic");
    expect(voiceProviderLabel("xai")).toBe("Grok");
  });
});
