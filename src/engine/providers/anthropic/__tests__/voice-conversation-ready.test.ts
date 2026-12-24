import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  clearProviderConfigs,
  listProviderConfigs,
  registerProviderConfig,
} from "@/engine/contract/registry.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { ANTHROPIC_VOICES } from "@/engine/providers/anthropic/conversation/voices.ts";
import { localPlaybackSpeed } from "@/engine/voice/conversation-holder.ts";
import { resolveConversationRoute } from "@/engine/voice/conversation-route.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

const saved = listProviderConfigs();
const savedBedrock = process.env.OTHERSIDE_USE_BEDROCK;

const tokens = {
  accessToken: "placeholder",
  refreshToken: "placeholder",
  expiresAt: 1,
};
const OAUTH: CredentialsBundle = {
  anthropic: { ...tokens, organizationUuid: "00000000-0000-4000-8000-000000000000" },
};

beforeAll(() => {
  delete process.env.OTHERSIDE_USE_BEDROCK;
  clearProviderConfigs();
  registerProviderConfig(config);
});

afterEach(() => {
  delete process.env.OTHERSIDE_USE_BEDROCK;
});

afterAll(() => {
  if (savedBedrock === undefined) delete process.env.OTHERSIDE_USE_BEDROCK;
  else process.env.OTHERSIDE_USE_BEDROCK = savedBedrock;
  clearProviderConfigs();
  for (const entry of saved) registerProviderConfig(entry);
});

describe("Anthropic spoken conversation readiness", () => {
  const ready = config.voiceConversation?.ready;

  it("has the service apply speaking speed", () => {
    expect(config.voiceConversation?.speedMode).toBe("native");
    expect(config.voiceConversation?.controls.speeds).toEqual([]);
  });

  it("never time-stretches a call's audio locally, whatever speed is stored", () => {
    expect(localPlaybackSpeed("anthropic", { voiceSpeed: 1.5 })).toBeUndefined();
    expect(localPlaybackSpeed("anthropic", { voiceSpeed: 2 })).toBeUndefined();
  });

  it("offers every listed language's voices, each under its wire key", () => {
    const voices = config.voiceConversation?.spokenVoices ?? [];
    expect(voices).toBe(ANTHROPIC_VOICES);
    expect(new Set(voices.map((voice) => voice.language)).size).toBe(57);
    expect(
      voices
        .filter((voice) => voice.language === "pt-BR")
        .map((voice) => `${voice.style}:${voice.voice}`),
    ).toEqual(["clara:pt-BR-clara", "suave:pt-BR-suave"]);
  });

  it("is ready for a claude.ai sign-in that names an organization", () => {
    expect(ready?.(OAUTH)).toBe(true);
  });

  it("is not ready for a sign-in without an organization, an API key, Bedrock or nothing", () => {
    expect(ready?.({ anthropic: tokens })).toBe(false);
    expect(ready?.({ anthropic: { apiKey: "sk-ant-placeholder" } })).toBe(false);
    expect(ready?.({ ...OAUTH, anthropicSignIn: "bedrock" })).toBe(false);
    expect(ready?.(null)).toBe(false);
  });

  it("offers the session's Anthropic sign-in for a call", () => {
    expect(
      resolveConversationRoute({
        sessionProvider: "anthropic",
        credentials: OAUTH,
        config: DEFAULT_CONFIG,
      }),
    ).toEqual({ kind: "ready", provider: "anthropic", reason: "session" });
  });
});
