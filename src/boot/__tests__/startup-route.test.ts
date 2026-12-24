import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { resolveStartupBroker } from "@/boot/startup-broker.ts";
import { defaultModelForProvider, resetRuntimeModelsForTests } from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { clearRoutingUsage, setProviderQuotaObservation } from "@/engine/session/usage/limits.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

const SIGNED_IN = {
  xai: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: 4e12 },
  codex: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: 4e12 },
  anthropic: { apiKey: "test-api-key" },
} as CredentialsBundle;

let cfg: UserConfig;

beforeAll(() => {
  registerAllProviders();
  cfg = {
    ...DEFAULT_CONFIG,
    defaultProvider: "xai",
    defaultModel: defaultModelForProvider("xai"),
  };
});

afterEach(() => {
  clearRoutingUsage();
  resetRuntimeModelsForTests();
});

function exhaust(provider: ProviderId): void {
  setProviderQuotaObservation(provider, {
    warning: null,
    routing: { trackingStatus: "tracked", balanceStatus: "exhausted" },
  });
}

function start(input: {
  provider?: string;
  model?: string;
  resumedOn?: string;
  allCreds?: CredentialsBundle;
  config?: Partial<UserConfig>;
}) {
  const resumeRecords = (
    input.resumedOn === undefined
      ? []
      : [
          {
            type: "session_meta",
            ts: "2026-01-01T00:00:00.000Z",
            provider: "xai",
            model: input.resumedOn,
          },
        ]
  ) as Parameters<typeof resolveStartupBroker>[0]["resumeRecords"];
  return resolveStartupBroker({
    mode: {
      kind: "interactive",
      yolo: false,
      permissionMode: null,
      resumeSessionId: null,
      resumeLatest: false,
      provider: input.provider ?? null,
      model: input.model ?? null,
      effort: null,
      thinkingDisplay: null,
      worktree: null,
      tmux: false,
    },
    cfg: { ...cfg, ...input.config },
    allCreds: input.allCreds ?? SIGNED_IN,
    resumeRecords,
    isResume: input.resumedOn !== undefined,
  });
}

describe("terminal start route", () => {
  test("starts a fresh session on the default route even while its quota is out", () => {
    exhaust("xai");
    const started = start({
      config: { fallbackProvider: "codex", fallbackModel: "gpt-6-luna" } as never,
    });
    expect(started.broker.read()).toMatchObject({
      provider: "xai",
      model: defaultModelForProvider("xai"),
    });
  });

  test("starts Codex on Astra 6.3 at medium effort and honors an explicit Astra 6.2", () => {
    expect(start({ provider: "codex" }).broker.read()).toMatchObject({
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: "medium",
    });
    expect(start({ provider: "codex", model: "gpt-6.2-astra" }).broker.read().model).toBe(
      "gpt-6.2-astra",
    );
  });

  test("keeps the model the launch named", () => {
    const started = start({ model: `xai/${defaultModelForProvider("xai")}` });
    expect(started.broker.read().provider).toBe("xai");
  });

  test("keeps a model the launch named that the catalog does not list", () => {
    const started = start({ model: "placeholder-unlisted-model" });
    expect(started.broker.read().provider).toBe("xai");
  });

  test("resumes a session on its recorded route", () => {
    const started = start({ resumedOn: defaultModelForProvider("xai") });
    expect(started.broker.read().provider).toBe("xai");
  });
});
