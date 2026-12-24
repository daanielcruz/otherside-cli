import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  clearProviderConfigs,
  listProviderConfigs,
  registerProviderConfig,
} from "@/engine/contract/registry.ts";
import type { ProviderConfig } from "@/engine/contract/types.ts";
import { jobList } from "@/engine/model/jobs/jobs.ts";
import type { Api } from "@/engine/translator/dispatch/types.ts";
import { withConfirmedProvider } from "@/engine/voice/conversation-fallback.ts";
import {
  conversationConfirmQuestion,
  conversationUnavailableMessage,
  resolveConversationRoute,
} from "@/engine/voice/conversation-route.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

const saved = listProviderConfigs();

/** Fixture providers: codex and xai can hold a conversation when their credential is stored. */
function fixture(id: ProviderId, capable: boolean): ProviderConfig<Api> {
  return {
    provider: { id, api: "codex-responses", sourceId: "builtin", label: id, shortKey: id },
    ...(capable
      ? {
          voiceConversation: {
            ready: (credentials: CredentialsBundle | null) =>
              credentials?.[id as "codex" | "xai"] !== undefined,
            controls: { speeds: [] },
            speedMode: "local",
            open: async () => {
              throw new Error("fixture providers open nothing");
            },
          },
        }
      : {}),
  } as unknown as ProviderConfig<Api>;
}

beforeAll(() => {
  clearProviderConfigs();
  registerProviderConfig(fixture("anthropic", false));
  registerProviderConfig(fixture("codex", true));
  registerProviderConfig(fixture("xai", true));
});

afterAll(() => {
  clearProviderConfigs();
  for (const config of saved) registerProviderConfig(config);
});

const token = { accessToken: "placeholder", refreshToken: "placeholder", expiresAt: 1 };
const NONE: CredentialsBundle = {};
const CODEX: CredentialsBundle = { codex: { ...token, accountId: "placeholder" } };
const BOTH: CredentialsBundle = { ...CODEX, xai: token } as CredentialsBundle;

function route(
  sessionProvider: ProviderId,
  credentials: CredentialsBundle,
  conversationFallbackProvider?: ProviderId,
) {
  return resolveConversationRoute({
    sessionProvider,
    credentials,
    config: conversationFallbackProvider
      ? { ...DEFAULT_CONFIG, conversationFallbackProvider }
      : DEFAULT_CONFIG,
  });
}

describe("which provider a spoken conversation uses", () => {
  it("uses the session's own provider whenever it can hold one, whatever is saved", () => {
    expect(route("codex", CODEX)).toEqual({ kind: "ready", provider: "codex", reason: "session" });
    expect(route("codex", BOTH, "xai")).toEqual({
      kind: "ready",
      provider: "codex",
      reason: "session",
    });
  });

  it("uses the saved conversation fallback while it is signed in", () => {
    expect(route("anthropic", CODEX, "codex")).toEqual({
      kind: "ready",
      provider: "codex",
      signInId: null,
      reason: "fallback",
    });
    expect(route("anthropic", BOTH, "xai")).toEqual({
      kind: "ready",
      provider: "xai",
      signInId: null,
      reason: "fallback",
    });
  });

  it("asks the first time, with every signed-in candidate, when nothing saved can be used", () => {
    expect(route("anthropic", CODEX)).toEqual({ kind: "confirm", candidates: ["codex"] });
    expect(route("anthropic", BOTH)).toEqual({ kind: "confirm", candidates: ["codex", "xai"] });
    expect(route("anthropic", CODEX, "xai")).toEqual({ kind: "confirm", candidates: ["codex"] });
    expect(route("codex", { xai: token } as CredentialsBundle)).toEqual({
      kind: "confirm",
      candidates: ["xai"],
    });
  });

  it("refuses, naming who could hold one once signed in, when no signed-in provider can", () => {
    expect(route("anthropic", NONE)).toEqual({ kind: "unavailable", capable: ["codex", "xai"] });
    expect(route("anthropic", NONE, "codex")).toEqual({
      kind: "unavailable",
      capable: ["codex", "xai"],
    });
    expect(route("codex", NONE)).toEqual({ kind: "unavailable", capable: ["codex", "xai"] });
    expect(conversationUnavailableMessage(["codex", "xai"])).toBe(
      "Spoken conversation needs Codex or xAI signed in.",
    );
  });

  it("names the provider that will be used in the first-time question", () => {
    expect(conversationConfirmQuestion("codex", "anthropic")).toBe(
      "Anthropic cannot hold a spoken conversation. Use Codex for spoken conversations from now on?",
    );
  });
});

describe("the voice conversation job", () => {
  it("reads the older conversation fallback key as the list's second choice, and a saved list over it", () => {
    expect(jobList("voiceConversation", DEFAULT_CONFIG)).toEqual(["session"]);
    const old = { ...DEFAULT_CONFIG, conversationFallbackProvider: "xai" as const };
    expect(jobList("voiceConversation", old)).toEqual(["session", "xai"]);
    const saved = { ...old, jobs: { voiceConversation: ["session", "codex"] } };
    expect(route("anthropic", BOTH, undefined)).toEqual({
      kind: "confirm",
      candidates: ["codex", "xai"],
    });
    expect(
      resolveConversationRoute({ sessionProvider: "anthropic", credentials: BOTH, config: saved }),
    ).toEqual({ kind: "ready", provider: "codex", signInId: null, reason: "fallback" });
  });

  it("puts a confirmed provider ahead of the fixed choices that could not hold one", () => {
    expect(withConfirmedProvider(["session"], "codex")).toEqual(["session", "codex"]);
    expect(withConfirmedProvider(["session", "xai"], "codex")).toEqual(["session", "codex", "xai"]);
    expect(withConfirmedProvider(["session", "codex", "xai"], "codex")).toEqual([
      "session",
      "codex",
      "xai",
    ]);
  });
});
