import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { canSendNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import { shortTextRoute } from "@/engine/model/facts/cheapest-strongest.ts";
import { resolveJob } from "@/engine/model/jobs/resolve.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { resolveImageGeneratorProvider } from "@/engine/providers/image-generation.ts";
import { clearRoutingUsage, setProviderQuotaObservation } from "@/engine/session/usage/limits.ts";
import { imageParserRoute } from "@/engine/tools/builtins/image/parse-image.ts";
import { webSearchTarget } from "@/engine/tools/websearch/fallback.ts";
import { resolveVoiceProvider } from "@/engine/voice/index.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import {
  PROVIDER_ID_VALUES,
  type ProviderId,
  type ProviderModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import { defaultSessionRoute } from "@/modes/acp/session/broker.ts";

/**
 * Which route each job uses, for every session route × sign-in state × quota state,
 * with no job setting changed. Each job is reached through the code that runs it.
 */

const SESSIONS: readonly ProviderModelRoute[] = [
  { provider: "anthropic", model: "claude-opus-5-5" },
  { provider: "anthropic", model: "claude-sonnet-5-5" },
  { provider: "codex", model: "gpt-6-astra" },
  { provider: "xai", model: "grok-4.7" },
  { provider: "antigravity", model: "gemini-4-hydrogen" },
  { provider: "zai", model: "glm-5.3" },
  { provider: "zai", model: "glm-5.3-flash" },
  { provider: "kimi", model: "k3" },
  { provider: "minimax", model: "minimax-m3.1-flash" },
  { provider: "deepseek", model: "deepseek-v4-pro" },
  { provider: "deepseek", model: "deepseek-flash" },
  { provider: "openai", model: "placeholder-custom-model" },
];

type Cell = {
  session: ProviderModelRoute;
  /** Every provider is signed in, or none is. */
  signedIn: boolean;
  /** Every provider is out of quota, or none is. */
  outOfQuota: boolean;
};

function cells(): Cell[] {
  return SESSIONS.flatMap((session) =>
    [true, false].flatMap((signedIn) =>
      [true, false].map((outOfQuota) => ({ session, signedIn, outOfQuota })),
    ),
  );
}

function bundle(signedIn: boolean): CredentialsBundle {
  if (!signedIn) return {} as CredentialsBundle;
  const placeholder = { apiKey: "test-key", accessToken: "test-access", refreshToken: "test" };
  return Object.fromEntries(
    PROVIDER_ID_VALUES.map((provider) => [
      provider,
      provider === "codex" ? { accessToken: "test-access", refreshToken: "test" } : placeholder,
    ]),
  ) as unknown as CredentialsBundle;
}

function setQuota(outOfQuota: boolean): void {
  clearRoutingUsage();
  if (!outOfQuota) return;
  for (const provider of PROVIDER_ID_VALUES)
    setProviderQuotaObservation(provider, {
      warning: null,
      routing: {
        trackingStatus: "tracked",
        balanceStatus: "exhausted",
        resetsAtEpochMs: Date.parse("2099-01-01T00:00:00.000Z"),
      },
    });
}

function label(cell: Cell): string {
  const { provider, model } = cell.session;
  return `${provider}/${model} ${cell.signedIn ? "signed in" : "signed out"} ${cell.outOfQuota ? "out of quota" : "with quota"}`;
}

function eachCell(run: (cell: Cell, credentials: CredentialsBundle) => void): void {
  for (const cell of cells()) {
    setQuota(cell.outOfQuota);
    run(cell, bundle(cell.signedIn));
  }
}

/** The model each provider writes short text with; absent, the session's own. */
const SHORT_TEXT_MODEL: Partial<Record<ProviderId, string>> = {
  anthropic: "claude-haiku-5-5",
  codex: "gpt-6-luna",
  xai: "grok-composer-2.5-fast",
  antigravity: "gemini-4-hydrogen-low",
  zai: "glm-5.3-flash",
  kimi: "kimi-for-coding-highspeed",
  minimax: "minimax-m3",
  deepseek: "deepseek-flash",
};

const IMAGE_GENERATORS: readonly ProviderId[] = ["codex", "xai", "antigravity"];
const DICTATION: readonly ProviderId[] = ["anthropic", "codex", "xai", "antigravity"];

/** How today's code answers each job for a cell. */
const today = {
  start(config: UserConfig): ProviderModelRoute {
    return defaultSessionRoute(config);
  },
  text(session: ProviderModelRoute): ProviderModelRoute {
    return shortTextRoute(session);
  },
  /** An inline image: read by the session itself, handed to a parser, or redacted. */
  inlineImage(
    session: ProviderModelRoute,
    config: UserConfig,
  ): "session" | ProviderModelRoute | null {
    if (canSendNatively(session.provider, session.model)) return "session";
    const route = imageParserRoute(session, config);
    return "error" in route ? null : route;
  },
  /** An image the Read tool hands over for a description. */
  describedImage(session: ProviderModelRoute, config: UserConfig): ProviderModelRoute | null {
    const route = imageParserRoute(session, config);
    return "error" in route ? null : route;
  },
  imageGeneration(session: ProviderModelRoute, config: UserConfig): ProviderId | null {
    return resolveImageGeneratorProvider(config, session.provider);
  },
  webSearch(
    session: ProviderModelRoute,
    config: UserConfig,
    credentials: CredentialsBundle,
  ): "session" | "duckduckgo" | ProviderId | null {
    const resolution = resolveJob("webSearch", { session, config, credentials });
    const target = webSearchTarget(resolution, session);
    return target instanceof Error ? null : target;
  },
  dictation(session: ProviderModelRoute, config: UserConfig): ProviderId | null {
    return resolveVoiceProvider(config, session.provider);
  },
};

const NO_JOB_SETTINGS: UserConfig = { ...DEFAULT_CONFIG };

beforeAll(() => {
  bootstrapLlmApiRegistry();
});

afterEach(() => {
  clearRoutingUsage();
});

describe("main conversation", () => {
  it("starts on the default model whatever its quota, even with an older build's backup saved", () => {
    const config = {
      ...DEFAULT_CONFIG,
      fallbackProvider: "codex",
      fallbackModel: "gpt-6-astra",
    } as UserConfig;
    eachCell(() => {
      expect(today.start(config)).toEqual({ provider: "anthropic", model: "claude-opus-5-6" });
    });
  });
});

describe("titles and short text", () => {
  it("uses the session provider's light model, whatever the sign-in and quota", () => {
    eachCell((cell) => {
      const model = SHORT_TEXT_MODEL[cell.session.provider] ?? cell.session.model;
      expect(today.text(cell.session), label(cell)).toEqual({
        provider: cell.session.provider,
        model,
      });
    });
  });
});

describe("reading images", () => {
  const INLINE: Record<string, "session" | ProviderModelRoute | null> = {
    "anthropic/claude-opus-5-5": "session",
    "anthropic/claude-sonnet-5-5": "session",
    "codex/gpt-6-astra": "session",
    "xai/grok-4.7": { provider: "xai", model: "grok-4.6" },
    "antigravity/gemini-4-hydrogen": "session",
    "zai/glm-5.3": null,
    "zai/glm-5.3-flash": "session",
    "kimi/k3": "session",
    "minimax/minimax-m3.1-flash": "session",
    "deepseek/deepseek-v4-pro": null,
    "deepseek/deepseek-flash": "session",
    "openai/placeholder-custom-model": null,
  };

  it("lets a session that sees images read them, hands them to its own parser model, or redacts them", () => {
    eachCell((cell) => {
      const key = `${cell.session.provider}/${cell.session.model}`;
      expect(today.inlineImage(cell.session, NO_JOB_SETTINGS), label(cell)).toEqual(
        INLINE[key] ?? null,
      );
    });
  });

  it("hands an inline image to the parser set in the old key when the session cannot read it", () => {
    const config: UserConfig = { ...DEFAULT_CONFIG, imageParserProvider: "codex" };
    // A saved parser names the standard sign-in, whichever one the session is on.
    const parser = { provider: "codex" as const, model: "gpt-6.3-astra", signInId: null };
    eachCell((cell) => {
      const key = `${cell.session.provider}/${cell.session.model}`;
      const own = INLINE[key];
      expect(today.inlineImage(cell.session, config), label(cell)).toEqual(own ?? parser);
    });
  });

  const DESCRIBED: Record<string, ProviderModelRoute | null> = {
    "anthropic/claude-opus-5-5": { provider: "anthropic", model: "claude-opus-5-5" },
    "anthropic/claude-sonnet-5-5": { provider: "anthropic", model: "claude-sonnet-5-5" },
    "codex/gpt-6-astra": { provider: "codex", model: "gpt-6-astra" },
    "xai/grok-4.7": { provider: "xai", model: "grok-4.6" },
    "antigravity/gemini-4-hydrogen": { provider: "antigravity", model: "gemini-4-hydrogen" },
    "zai/glm-5.3": null,
    "zai/glm-5.3-flash": { provider: "zai", model: "glm-5.3-flash" },
    "kimi/k3": { provider: "kimi", model: "k3" },
    "minimax/minimax-m3.1-flash": { provider: "minimax", model: "minimax-m3.1-flash" },
    "deepseek/deepseek-v4-pro": null,
    "deepseek/deepseek-flash": { provider: "deepseek", model: "deepseek-flash" },
    "openai/placeholder-custom-model": null,
  };

  it("describes an image for the Read tool with the session's provider when that provider sees images", () => {
    eachCell((cell) => {
      const key = `${cell.session.provider}/${cell.session.model}`;
      expect(today.describedImage(cell.session, NO_JOB_SETTINGS), label(cell)).toEqual(
        DESCRIBED[key] ?? null,
      );
    });
  });
});

describe("generating images", () => {
  it("uses the session's provider when it generates images, else none", () => {
    eachCell((cell) => {
      const { provider } = cell.session;
      expect(today.imageGeneration(cell.session, NO_JOB_SETTINGS), label(cell)).toBe(
        IMAGE_GENERATORS.includes(provider) ? provider : null,
      );
    });
  });

  it("uses the saved provider only without a native generator and respects an explicit opt-out", () => {
    eachCell((cell) => {
      const named = { ...DEFAULT_CONFIG, imageGenProvider: "zai" } as UserConfig;
      const off = { ...DEFAULT_CONFIG, imageGenProvider: "off" } as UserConfig;
      const { provider } = cell.session;
      expect(today.imageGeneration(cell.session, named), label(cell)).toBe(
        IMAGE_GENERATORS.includes(provider) ? provider : "zai",
      );
      expect(today.imageGeneration(cell.session, off), label(cell)).toBeNull();
    });
  });
});

describe("web search", () => {
  const NATIVE: readonly ProviderId[] = [
    "xai",
    "anthropic",
    "antigravity",
    "codex",
    "deepseek",
    "zai",
    "kimi",
    "minimax",
  ];

  it("searches with the session's provider when it searches, else with DuckDuckGo", () => {
    eachCell((cell, credentials) => {
      const { provider } = cell.session;
      expect(today.webSearch(cell.session, NO_JOB_SETTINGS, credentials), label(cell)).toBe(
        NATIVE.includes(provider) ? "session" : "duckduckgo",
      );
    });
  });

  it("falls back to the provider the old key names only while it is signed in", () => {
    const config: UserConfig = { ...DEFAULT_CONFIG, webSearchFallbackProvider: "kimi" };
    eachCell((cell, credentials) => {
      const { provider } = cell.session;
      const fallback = cell.signedIn ? "kimi" : null;
      expect(today.webSearch(cell.session, config, credentials), label(cell)).toBe(
        NATIVE.includes(provider) ? "session" : fallback,
      );
    });
  });
});

describe("dictation", () => {
  it("dictates with the session's provider when it can, else not at all", () => {
    eachCell((cell) => {
      const { provider } = cell.session;
      expect(today.dictation(cell.session, NO_JOB_SETTINGS), label(cell)).toBe(
        DICTATION.includes(provider) ? provider : null,
      );
    });
  });

  it("dictates with the provider the old key names, or not at all when it says off", () => {
    eachCell((cell) => {
      const named: UserConfig = { ...DEFAULT_CONFIG, voiceProvider: "codex" };
      const off: UserConfig = { ...DEFAULT_CONFIG, voiceProvider: "off" };
      expect(today.dictation(cell.session, named), label(cell)).toBe("codex");
      expect(today.dictation(cell.session, off), label(cell)).toBeNull();
    });
  });
});
