import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { markExtraSignInExpired } from "@/engine/accounts/extra-sign-in-support.ts";
import {
  closeSessionSignIns,
  isSessionSignInStop,
  openSessionSignIns,
  resolveSessionSignIn,
  sessionAccount,
  signInOverrideRef,
} from "@/engine/accounts/session-sign-in.ts";
import { defaultModelForProvider } from "@/engine/model/catalog.ts";
import { formatJobEntry, parseJobEntry } from "@/engine/model/jobs/jobs.ts";
import {
  jobProviderTarget,
  jobRoute,
  jobSignInId,
  resolveJob,
} from "@/engine/model/jobs/resolve.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  hasImageGeneratorSignIn,
  resolveImageGeneratorTarget,
} from "@/engine/providers/image-generation.ts";
import {
  applySettingPatch,
  type LineupSetting,
  settingChange,
  settingsFor,
} from "@/engine/settings/index.ts";
import { resolveConversationRoute } from "@/engine/voice/conversation-route.ts";
import { resolveVoiceTarget } from "@/engine/voice/index.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { loadAll, saveFor } from "@/kernel/storage/credentials.ts";
import { addExtraSignIn, removeExtraSignIn } from "@/kernel/storage/extra-sign-ins.ts";

registerAllProviders();

let env: IsolatedTestEnv | undefined;

function extraApiKey(apiKey: string, label?: string) {
  return () => ({
    kind: "api_key",
    ...(label !== undefined ? { label } : {}),
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "e".repeat(64) },
    credential: { apiKey },
  });
}

beforeEach(() => {
  env = isolateTestEnv({ prefix: "otherside-job-extras-" });
});

afterEach(() => {
  env?.restore();
  env = undefined;
});

describe("extra sign-ins in job lists", () => {
  it("parses and formats provider:signInId and provider:signInId/model while keeping legacy entries unchanged", () => {
    expect(parseJobEntry("anthropic")).toEqual({ provider: "anthropic" });
    expect(parseJobEntry("anthropic:x2")).toEqual({ provider: "anthropic", signInId: "x2" });
    expect(parseJobEntry("anthropic/claude-sonnet-4-5")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
    });
    expect(parseJobEntry("anthropic:x2/claude-sonnet-4-5")).toEqual({
      provider: "anthropic",
      signInId: "x2",
      model: "claude-sonnet-4-5",
    });
    expect(parseJobEntry("anthropic:bad")).toBeNull();
    expect(formatJobEntry({ provider: "anthropic", signInId: "x2" })).toBe("anthropic:x2");
    expect(
      formatJobEntry({ provider: "anthropic", signInId: "x2", model: "claude-sonnet-4-5" }),
    ).toBe("anthropic:x2/claude-sonnet-4-5");
    expect(formatJobEntry({ provider: "anthropic" })).toBe("anthropic");
  });

  it("lists usable extra sign-ins in fixedChoices with /model labels even when standard is signed out", async () => {
    const extraId = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-extra-only"));
    const credentials = await loadAll();
    const list = settingsFor({
      config: DEFAULT_CONFIG,
      credentials,
      directory: env!.root,
      outputStyles: [],
      route: {
        provider: "deepseek",
        model: "deepseek-chat",
        fastMode: false,
        multiProvider: false,
      },
    });
    const imageParsing = list.find((s) => s.id === "job.imageParsing") as LineupSetting | undefined;
    expect(imageParsing).toBeDefined();
    const extraChoice = imageParsing!.fixed.find((c) =>
      c.entry.startsWith(`anthropic:${extraId}/`),
    );
    expect(extraChoice).toBeDefined();
    expect(extraChoice!.label).toContain("· Anthropic₂");
    expect(imageParsing!.fixed.some((c) => c.entry.startsWith("anthropic/"))).toBe(false);
  });

  it("resolves credentials and attributes usage to the extra sign-in, not the standard account", async () => {
    await saveFor("anthropic", { apiKey: "sk-ant-fixture-standard" });
    const extraId = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-extra-2"));
    const credentials = await loadAll();
    const model = defaultModelForProvider("anthropic");

    const cfg: UserConfig = {
      ...DEFAULT_CONFIG,
      jobs: { imageParsing: [`anthropic:${extraId}/${model}`] },
    };
    const resolution = resolveJob("imageParsing", {
      session: { provider: "deepseek", model: "deepseek-chat" },
      config: cfg,
      credentials,
    });
    const route = jobRoute(resolution);
    expect(route).toEqual({
      provider: "anthropic",
      model,
      signInId: extraId,
    });

    const resolved = resolveSessionSignIn(
      signInOverrideRef("anthropic", route!.signInId),
      "anthropic",
    );
    expect(resolved.kind).toBe("extra");
    if (resolved.kind === "extra") {
      expect(resolved.entry.id).toBe(extraId);
      expect((resolved.entry.credential as { apiKey: string }).apiKey).toBe(
        "sk-ant-fixture-extra-2",
      );
    }

    const extraAccount = sessionAccount(signInOverrideRef("anthropic", extraId), "anthropic");
    const stdAccount = sessionAccount(signInOverrideRef("anthropic", null), "anthropic");
    expect(extraAccount).not.toBe(stdAccount);
  });

  it("resolves provider jobs (imageGeneration, webSearch, dictation, voiceConversation) with signInId", async () => {
    await saveFor("codex", { apiKey: "sk-codex-fixture-std" });
    const codexExtra = await addExtraSignIn("codex", () => ({
      kind: "oauth",
      addedAt: "2026-11-12T00:00:00.000Z",
      install: { deviceId: "e".repeat(64) },
      credential: {
        accessToken: "codex-oauth-fixture",
        refreshToken: "rt-fixture",
        expiresAt: Date.now() + 3_600_000,
        accountId: "acct-fixture",
      },
    }));
    const zaiExtra = await addExtraSignIn("zai", extraApiKey("sk-zai-fixture-extra"));
    const credentials = await loadAll();

    const cfg: UserConfig = {
      ...DEFAULT_CONFIG,
      jobs: {
        imageGeneration: [`zai:${zaiExtra}`],
        webSearch: [`zai:${zaiExtra}`],
        dictation: [`codex:${codexExtra}`],
        voiceConversation: [`codex:${codexExtra}`],
      },
    };

    const imgTarget = resolveImageGeneratorTarget(cfg, "deepseek");
    expect(imgTarget).toEqual({ provider: "zai", signInId: zaiExtra });
    expect(hasImageGeneratorSignIn("zai", undefined, zaiExtra)).toBe(true);

    const webRes = resolveJob("webSearch", {
      session: { provider: "openai", model: "custom" },
      config: cfg,
      credentials,
    });
    expect(jobProviderTarget(webRes)).toEqual({ provider: "zai", signInId: zaiExtra });

    const voiceTarget = resolveVoiceTarget(cfg, "deepseek");
    expect(voiceTarget).toEqual({ provider: "codex", signInId: codexExtra });

    const convRoute = resolveConversationRoute({
      sessionProvider: "deepseek",
      config: cfg,
      credentials,
    });
    expect(convRoute).toMatchObject({ kind: "ready", provider: "codex", signInId: codexExtra });
  });

  it("falls through on removed or expired extra sign-in and never uses the standard account", async () => {
    await saveFor("anthropic", { apiKey: "sk-ant-fixture-std" });
    await saveFor("minimax", { apiKey: "sk-minimax-fixture-fallback" });
    await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-keep")); // x1
    const expiredId = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-exp")); // x2
    const removedId = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-rem")); // x3
    markExtraSignInExpired("anthropic", expiredId);
    await removeExtraSignIn("anthropic", removedId);
    const credentials = await loadAll();

    const anthropicModel = defaultModelForProvider("anthropic");
    const minimaxModel = defaultModelForProvider("minimax");
    const cfg: UserConfig = {
      ...DEFAULT_CONFIG,
      jobs: {
        imageParsing: [
          `anthropic:${removedId}/${anthropicModel}`,
          `anthropic:${expiredId}/${anthropicModel}`,
          `minimax/${minimaxModel}`,
        ],
      },
    };
    const res = resolveJob("imageParsing", {
      session: { provider: "deepseek", model: "deepseek-chat" },
      config: cfg,
      credentials,
    });
    expect(res.lines[0]?.status).toBe("signedOut");
    expect(res.lines[0]?.detail).toContain("removed");
    expect(res.lines[1]?.status).toBe("signedOut");
    expect(res.lines[1]?.detail).toBe("Anthropic₃ has expired.");
    expect(jobRoute(res)).toEqual({ provider: "minimax", model: minimaxModel, signInId: null });
    expect(jobSignInId(res)).toBeNull();

    // Even if an expired/removed extra is the only entry, resolving its sign-in stops rather than using standard.
    expect(() =>
      resolveSessionSignIn(signInOverrideRef("anthropic", removedId), "anthropic"),
    ).toThrow();
    try {
      resolveSessionSignIn(signInOverrideRef("anthropic", expiredId), "anthropic");
    } catch (error) {
      expect(isSessionSignInStop(error)).toBe(true);
    }
  });

  it("plain fixed entry uses standard account even when session is on an extra, and provider-bound override ignores other providers", async () => {
    const sessionId = "00000000-0000-4000-8000-00000000e001";
    await saveFor("anthropic", { apiKey: "sk-ant-fixture-std" });
    await saveFor("codex", { apiKey: "sk-codex-fixture-std" });
    const antExtra = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-extra"));
    const codexExtra = await addExtraSignIn("codex", extraApiKey("sk-codex-fixture-extra"));
    expect(antExtra).toBe(codexExtra); // Both are "x1"
    const credentials = await loadAll();
    const model = defaultModelForProvider("anthropic");

    openSessionSignIns(sessionId, { anthropic: antExtra });
    try {
      const cfg: UserConfig = {
        ...DEFAULT_CONFIG,
        jobs: { imageParsing: [`anthropic/${model}`] },
      };
      const res = resolveJob("imageParsing", {
        session: { provider: "deepseek", model: "deepseek-chat" },
        sessionId,
        config: cfg,
        credentials,
      });
      const route = jobRoute(res);
      const signInId = jobSignInId(res);
      expect(route).toEqual({ provider: "anthropic", model, signInId: null });
      expect(signInId).toBeNull();
      const resolved = resolveSessionSignIn(
        { sessionId, ...signInOverrideRef("anthropic", signInId) },
        "anthropic",
      );
      expect(resolved.kind).toBe("standard");

      // Override bound to codex:x1 is ignored when resolving anthropic (uses session's anthropic extra).
      const cross = resolveSessionSignIn(
        { sessionId, ...signInOverrideRef("codex", codexExtra) },
        "anthropic",
      );
      expect(cross.kind).toBe("extra");
      if (cross.kind === "extra") {
        expect((cross.entry.credential as { apiKey: string }).apiKey).toBe("sk-ant-fixture-extra");
      }
    } finally {
      closeSessionSignIns(sessionId);
    }
  });

  it("webSearch without skips one account while trying another of the same provider, and dictation rejects Anthropic API-key extra", async () => {
    await saveFor("zai", { apiKey: "sk-zai-fixture-std" });
    const zaiExtra = await addExtraSignIn("zai", extraApiKey("sk-zai-fixture-extra"));
    const antApiExtra = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-apikey"));
    const credentials = await loadAll();

    const webRes = resolveJob("webSearch", {
      session: { provider: "openai", model: "custom" },
      config: { ...DEFAULT_CONFIG, jobs: { webSearch: ["zai", `zai:${zaiExtra}`] } },
      credentials,
      without: { provider: "zai", signInId: null },
    });
    expect(jobProviderTarget(webRes)).toEqual({ provider: "zai", signInId: zaiExtra });

    const dictRes = resolveJob("dictation", {
      session: { provider: "deepseek", model: "deepseek-chat" },
      config: { ...DEFAULT_CONFIG, jobs: { dictation: [`anthropic:${antApiExtra}`] } },
      credentials,
    });
    expect(dictRes.lines[0]?.status).toBe("cannot");
    expect(dictRes.lines[0]?.detail).toContain("subscription");
  });

  it("round-trips extra sign-in entries through settingsFor and settingChange without altering message shape", async () => {
    const extraId = await addExtraSignIn("anthropic", extraApiKey("sk-ant-fixture-acp"));
    const credentials = await loadAll();
    const model = defaultModelForProvider("anthropic");
    const ctx = {
      config: DEFAULT_CONFIG,
      credentials,
      directory: env!.root,
      outputStyles: [],
      route: {
        provider: "deepseek" as const,
        model: "deepseek-chat",
        fastMode: false,
        multiProvider: false,
      },
    };
    const entry = `anthropic:${extraId}/${model}`;
    const change = settingChange(ctx, "job.imageParsing", [entry]);
    expect("patch" in change).toBe(true);
    if (!("patch" in change)) return;
    const nextCfg = { ...DEFAULT_CONFIG };
    applySettingPatch(nextCfg, change.patch);
    expect(nextCfg.jobs?.imageParsing).toEqual([entry]);

    const after = settingsFor({ ...ctx, config: nextCfg });
    const setting = after.find((s) => s.id === "job.imageParsing") as LineupSetting;
    expect(setting.value[0]?.entry).toBe(entry);
    expect(setting.value[0]?.label).toContain("Anthropic₂");
  });
});
