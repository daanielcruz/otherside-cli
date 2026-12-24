import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  type ChoiceSetting,
  type SettingChange,
  SettingRefusal,
  type SettingsContext,
  settingChange,
  settingsFor,
} from "@/engine/settings/index.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

const SIGNED_IN = {
  codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 },
} as unknown as CredentialsBundle;
const ON_CODEX: UserConfig = {
  ...DEFAULT_CONFIG,
  defaultProvider: "codex",
  defaultModel: "gpt-6.1-sol",
};

function context(overrides: Partial<SettingsContext> = {}): SettingsContext {
  return {
    config: ON_CODEX,
    credentials: SIGNED_IN,
    outputStyles: [{ value: "default", label: "default", description: "Fixture default style" }],
    ...overrides,
  };
}

function choiceOf(ctx: SettingsContext, id: string): ChoiceSetting {
  const setting = settingsFor(ctx).find((candidate) => candidate.id === id);
  if (setting?.kind !== "choice") throw new Error(`Missing choice ${id}`);
  return setting;
}

function change(ctx: SettingsContext, id: string, value: unknown): SettingChange {
  const result = settingChange(ctx, id, value);
  if (result instanceof SettingRefusal) throw result;
  return result;
}

beforeAll(() => {
  registerAllProviders();
  setCredentialsLoaderForTests(() => SIGNED_IN);
});
afterAll(() => setCredentialsLoaderForTests(null));

describe("pages", () => {
  it("puts the overrides and agent routing on the models page, voice on its own, the rest on the behaviour page", () => {
    const settings = settingsFor(context());
    const on = (page: string) =>
      settings.filter((setting) => setting.page === page).map((setting) => setting.id);
    expect(on("routing")).toEqual([
      "job.imageParsing",
      "job.imageGeneration",
      "job.webSearch",
      "multiProvider",
    ]);
    expect(on("voice")).toEqual([
      "job.dictation",
      "job.voiceConversation",
      "voiceInputDevice",
      "voiceOutputDevice",
      "voiceDuplex",
      "voiceSpeed",
      "voiceLanguage",
    ]);
    expect(on("agent")).toEqual([
      "defaultMode",
      "effortLevel",
      "autoCompact",
      "showThinkingSummaries",
      "parallelTasks",
      "enableWorkflows",
      "workflowSizeGuideline",
      "outputStyle",
      "language",
    ]);
    expect(settings.length).toBe(on("routing").length + on("voice").length + on("agent").length);
  });

  it("offers no default model, backup model or fast mode: /model and the prompt bar choose them", () => {
    const backup = { ...context().config, fallbackProvider: "codex", fallbackModel: "gpt-6-luna" };
    const ids = settingsFor(context({ config: backup as never })).map((setting) => setting.id);
    expect(ids).not.toContain("defaultRoute");
    expect(ids).not.toContain("fallbackRoute");
    expect(ids.some((id) => id.startsWith("fastMode."))).toBe(false);
    expect(settingChange(context(), "defaultRoute", ["codex/gpt-6-luna"])).toBeInstanceOf(
      SettingRefusal,
    );
  });
});

describe("workflows", () => {
  it("defaults to keyword-only activation and writes the persistent user toggle", () => {
    const ctx = context();
    const settings = settingsFor(ctx);
    expect(settings.find((entry) => entry.id === "enableWorkflows")?.value).toBe(false);
    expect(change(ctx, "enableWorkflows", true)).toEqual({
      id: "enableWorkflows",
      patch: { enableWorkflows: true },
      scope: { kind: "user" },
    });
  });
});

describe("effort", () => {
  it("offers the default model's effort levels beside an unset default", () => {
    const effort = choiceOf(context(), "effortLevel");
    expect(effort).toMatchObject({ group: "Conversation", page: "agent", value: "default" });
    expect(effort.options.map((option) => option.value)).toEqual([
      "default",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(effort.options.map((option) => option.label)).toEqual([
      "Default (high)",
      "Low",
      "Medium",
      "High",
      "Extra high",
      "Max",
    ]);
  });

  it("writes a level, and the unset default removes it", () => {
    expect(change(context(), "effortLevel", "low").patch).toEqual({ effortLevel: "low" });
    const config = { ...ON_CODEX, effortLevel: "low" as const };
    expect(change(context({ config }), "effortLevel", "default").patch).toEqual({
      effortLevel: undefined,
    });
  });

  it("refuses a level the default model does not offer, naming the setting", () => {
    expect(settingChange(context(), "effortLevel", "fixture")).toMatchObject({
      settingId: "effortLevel",
    });
  });
});

describe("permission mode", () => {
  it("offers every mode and writes the one chosen", () => {
    const mode = choiceOf(context(), "defaultMode");
    expect(mode).toMatchObject({
      label: "Permission mode",
      help: "New sessions start in this mode.",
      group: "Permissions",
      page: "agent",
      value: "accept-edits",
    });
    expect(mode.options.map(({ value, label }) => [value, label])).toEqual([
      ["default", "Supervised"],
      ["accept-edits", "Auto-accept edits"],
      ["yolo", "Yolo"],
    ]);
    expect(change(context(), "defaultMode", "default")).toEqual({
      id: "defaultMode",
      patch: { defaultMode: "default" },
      scope: { kind: "user" },
    });
  });

  it("offers only the mode policy sets, and refuses another naming the setting", () => {
    const policy = join(configRoot(), "managed-settings.json");
    writeFileSync(policy, JSON.stringify({ defaultMode: "default" }));
    try {
      const config = { ...ON_CODEX, defaultMode: "yolo" as const };
      expect(choiceOf(context({ config }), "defaultMode")).toMatchObject({
        value: "default",
        options: [{ value: "default", label: "Supervised" }],
      });
      expect(settingChange(context({ config }), "defaultMode", "yolo")).toMatchObject({
        settingId: "defaultMode",
        message: "Permission mode can be set to Supervised.",
      });
    } finally {
      rmSync(policy, { force: true });
    }
  });
});
