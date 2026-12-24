import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { resolveJob } from "@/engine/model/jobs/resolve.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { clearRoutingUsage, setProviderQuotaObservation } from "@/engine/session/usage/limits.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

const DEEPSEEK: ProviderModelRoute = { provider: "deepseek", model: "deepseek-v4-pro" };
const CODEX_SIGNED_IN = { codex: { accessToken: "test-access" } } as CredentialsBundle;

beforeAll(() => {
  bootstrapLlmApiRegistry();
});

afterEach(() => {
  clearRoutingUsage();
});

function exhaust(provider: ProviderId): void {
  expect(providerRouteability(provider).quotaBlocked).toBe(false);
  setProviderQuotaObservation(provider, {
    warning: null,
    routing: { trackingStatus: "tracked", balanceStatus: "exhausted" },
  });
  expect(providerRouteability(provider).quotaBlocked).toBe(true);
}

function config(patch: Partial<UserConfig>): UserConfig {
  return { ...DEFAULT_CONFIG, ...patch };
}

describe("resolveJob", () => {
  it("uses native capabilities before saved choices and restores the choices on a text-only route", () => {
    const jobs = {
      imageParsing: ["codex/gpt-6-luna"],
      imageGeneration: ["zai"],
      webSearch: ["duckduckgo"],
    };
    const input = {
      config: config({ jobs }),
      credentials: { ...CODEX_SIGNED_IN, zai: { apiKey: "fixture" } },
    };
    const session = { provider: "codex", model: "gpt-6.3-astra" } as const;
    const native = { ...input, session };
    expect(resolveJob("imageParsing", native).target).toEqual(session);
    expect(resolveJob("imageGeneration", native).target).toEqual({ provider: "codex" });
    expect(resolveJob("webSearch", native).target).toEqual({ provider: "codex" });
    const text = { ...input, session: { provider: "openai", model: "text" } as const };
    expect(resolveJob("imageParsing", text).target).toEqual({
      provider: "codex",
      model: "gpt-6-luna",
    });
    expect(resolveJob("imageGeneration", text).target).toEqual({ provider: "zai" });
    expect(resolveJob("webSearch", text).target).toEqual({ provider: "duckduckgo" });
  });

  it("keeps the saved search available after the native service fails", () => {
    const input = {
      session: { provider: "minimax", model: "minimax-m3" } as const,
      config: config({ jobs: { webSearch: ["codex"] } }),
      credentials: CODEX_SIGNED_IN,
    };
    expect(resolveJob("webSearch", input).target).toEqual({ provider: "minimax" });
    expect(resolveJob("webSearch", { ...input, without: "minimax" }).target).toEqual({
      provider: "codex",
    });
  });

  it("uses the first choice that can do the job and says why", () => {
    const resolution = resolveJob("dictation", {
      session: { provider: "codex", model: "gpt-6-astra" },
      config: DEFAULT_CONFIG,
      credentials: CODEX_SIGNED_IN,
    });
    expect(resolution.uses).toBe(0);
    expect(resolution.target).toEqual({ provider: "codex" });
    expect(resolution.reason).toBe("the session's own");
  });

  it("skips a provider that cannot do the job and names it in the reason", () => {
    const resolution = resolveJob("dictation", {
      session: DEEPSEEK,
      config: DEFAULT_CONFIG,
      credentials: CODEX_SIGNED_IN,
    });
    expect(resolution.lines[0]).toMatchObject({
      status: "cannot",
      detail: "DeepSeek has no dictation.",
    });
    expect(resolution.target).toBeNull();
  });

  it("marks a fixed choice whose provider is signed out", () => {
    const resolution = resolveJob("imageGeneration", {
      session: DEEPSEEK,
      config: config({ imageGenProvider: "codex" }),
      credentials: {} as CredentialsBundle,
    });
    expect(resolution.lines[0]).toMatchObject({ status: "signedOut", detail: "Sign in to Codex." });
  });

  it("names an out-of-quota choice and moves to the next line", () => {
    exhaust("anthropic");
    const resolution = resolveJob("imageParsing", {
      session: null,
      config: config({
        jobs: { imageParsing: ["anthropic/claude-opus-5-5", "codex/gpt-6-astra"] },
      }),
      credentials: { ...CODEX_SIGNED_IN, anthropic: { apiKey: "test-key" } } as CredentialsBundle,
    });
    expect(resolution.lines[0]?.status).toBe("quotaBlocked");
    expect(resolution.uses).toBe(1);
    expect(resolution.target).toEqual({ provider: "codex", model: "gpt-6-astra" });
    expect(resolution.reason).toBe("backup: Anthropic is out of quota.");
  });

  it("marks a model its provider does not offer", () => {
    const resolution = resolveJob("imageParsing", {
      session: null,
      config: config({
        jobs: { imageParsing: ["anthropic/claude-opus-5-5", "codex/placeholder-unknown-model"] },
      }),
      credentials: CODEX_SIGNED_IN,
    });
    expect(resolution.lines[1]?.status).toBe("unknownModel");
  });

  it("runs on the first choice that names a target when none is ready, so the job reports its own failure", () => {
    const resolution = resolveJob("dictation", {
      session: DEEPSEEK,
      config: config({ voiceProvider: "codex" }),
      credentials: {} as CredentialsBundle,
    });
    expect(resolution.target).toEqual({ provider: "codex" });
    expect(resolution.reason).toBe("Sign in to Codex.");
  });

  it("is off when the list is empty", () => {
    const resolution = resolveJob("imageGeneration", {
      session: DEEPSEEK,
      config: config({ imageGenProvider: "off" }),
      credentials: CODEX_SIGNED_IN,
    });
    expect(resolution.uses).toBe(-1);
    expect(resolution.target).toBeNull();
  });

  it("keeps hosted search on the active provider", () => {
    const resolution = resolveJob("webSearch", {
      session: { provider: "xai", model: "grok-4.7" },
      config: config({ jobs: { webSearch: ["codex"] } }),
      credentials: CODEX_SIGNED_IN,
    });
    expect(resolution.target).toEqual({ provider: "xai" });
  });

  it("searches with DuckDuckGo when no provider can", () => {
    const resolution = resolveJob("webSearch", {
      session: { provider: "openai", model: "text" },
      config: DEFAULT_CONFIG,
      credentials: CODEX_SIGNED_IN,
    });
    expect(resolution.target).toEqual({ provider: "duckduckgo" });
  });

  it("never sends a job back to a provider that just failed it", () => {
    const resolution = resolveJob("webSearch", {
      session: { provider: "minimax", model: "minimax-m3.1-flash" },
      config: config({ webSearchFallbackProvider: "minimax" }),
      credentials: CODEX_SIGNED_IN,
      without: "minimax",
    });
    expect(resolution.target).toEqual({ provider: "duckduckgo" });
  });

  it("does not skip a choice that follows the session for its provider's quota", () => {
    exhaust("anthropic");
    const resolution = resolveJob("imageParsing", {
      session: { provider: "anthropic", model: "claude-opus-5-5" },
      config: { ...DEFAULT_CONFIG, jobs: { imageParsing: ["session:cheapest"] } } as UserConfig,
      credentials: {} as CredentialsBundle,
    });
    expect(resolution.target).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(resolution.reason).toBe("the session's own");
  });

  it("uses the cheaper vision model only when the active model cannot see images", () => {
    const input = {
      config: config({ jobs: { imageParsing: ["session:cheapest"] } }),
      credentials: CODEX_SIGNED_IN,
    };
    const read = (model: string) =>
      resolveJob("imageParsing", { ...input, session: { provider: "zai", model } });
    expect(read("glm-5.3").target).toEqual({ provider: "zai", model: "glm-5.3-flash" });
    expect(read("glm-5.4").target).toEqual({ provider: "zai", model: "glm-5.4" });
  });
});
