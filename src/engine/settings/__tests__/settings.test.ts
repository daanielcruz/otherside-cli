import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  type ChoiceSetting,
  type LineupSetting,
  type SettingChange,
  SettingRefusal,
  type SettingsContext,
  type SettingsRoute,
  saveSettingChange,
  settingChange,
  settingsFor,
} from "@/engine/settings/index.ts";
import { DEFAULT_CONFIG, loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

const STYLES = [
  { value: "default", label: "default", description: "Fixture default style" },
  { value: "Fixture", label: "Fixture", description: "Fixture style" },
];
const SIGNED_IN = {
  codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
  minimax: { apiKey: "fixture" },
  antigravity: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 1 },
} as unknown as CredentialsBundle;
const TEXT_ROUTE: SettingsRoute = {
  provider: "openai",
  model: "fixture-text-model",
  fastMode: false,
  multiProvider: false,
};

/** A context whose calls run on `provider`, the only one whose voice settings then show. */
function callOn(
  provider: "codex" | "antigravity" | "anthropic",
  config: Partial<UserConfig> = {},
): SettingsContext {
  return context({
    config: { ...DEFAULT_CONFIG, ...config, jobs: { voiceConversation: [provider] } },
  });
}

function context(overrides: Partial<SettingsContext> = {}): SettingsContext {
  return {
    config: DEFAULT_CONFIG,
    credentials: SIGNED_IN,
    outputStyles: STYLES,
    ...overrides,
  };
}

function find(ctx: SettingsContext, id: string) {
  return settingsFor(ctx).find((setting) => setting.id === id);
}

function change(ctx: SettingsContext, id: string, value: unknown): SettingChange {
  const result = settingChange(ctx, id, value);
  if (result instanceof SettingRefusal) throw result;
  return result;
}

beforeAll(registerAllProviders);

function choiceOf(ctx: SettingsContext, id: string): ChoiceSetting {
  const setting = find(ctx, id);
  if (setting?.kind !== "choice") throw new Error(`Missing choice ${id}`);
  return setting;
}

function lineupOf(ctx: SettingsContext, id: string): LineupSetting {
  const setting = find(ctx, id);
  if (setting?.kind !== "lineup") throw new Error(`Missing job ${id}`);
  return setting;
}

describe("job rows", () => {
  it("name the real model or provider that runs now, never a stand-in label", () => {
    const xai = { ...TEXT_ROUTE, provider: "xai" as const, model: "grok-4.6" };
    expect(lineupOf(context({ route: xai }), "job.imageGeneration").uses).toEqual({
      index: 0,
      target: { label: "xAI", provider: { id: "xai", name: "xAI" } },
      reason: "the session's own",
    });
    const route = { ...TEXT_ROUTE, provider: "anthropic" as const, model: "claude-opus-5-5" };
    const opus = lineupOf(context({ route }), "job.imageParsing");
    expect(opus.session.label).toBe("Opus 5.5 · Anthropic");
    expect(opus.uses.target?.route).toBe("anthropic/claude-opus-5-5");
    for (const setting of settingsFor(context()))
      expect(JSON.stringify(setting)).not.toContain("Session provider");
  });

  it("locks only the capabilities the active route can use", () => {
    const config = {
      ...DEFAULT_CONFIG,
      jobs: {
        imageParsing: ["codex/gpt-6-luna"],
        imageGeneration: ["minimax"],
        webSearch: ["duckduckgo"],
      },
    };
    const route = { ...TEXT_ROUTE, provider: "codex" as const, model: "gpt-6.3-astra" };
    const capable = context({ config, route });
    const text = context({ config, route: TEXT_ROUTE });
    for (const [job, entries] of Object.entries(config.jobs)) {
      const id = `job.${job}`;
      expect(lineupOf(capable, id)).toMatchObject({
        native: "active",
        fixed: [],
        follow: [],
        overridden: false,
      });
      expect(settingChange(capable, id, entries)).toBeInstanceOf(SettingRefusal);
      expect(settingChange(capable, id, null)).toBeInstanceOf(SettingRefusal);
      expect(lineupOf(text, id).value.map((item) => item.entry)).toEqual(entries);
      expect(settingChange(text, id, entries)).not.toBeInstanceOf(SettingRefusal);
    }
    const zai = { ...route, provider: "zai" as const };
    expect(
      lineupOf(context({ route: { ...zai, model: "glm-5.4" } }), "job.imageParsing"),
    ).toMatchObject({ native: "active" });
    expect(
      settingChange(context({ route: { ...zai, model: "glm-5.3" } }), "job.imageParsing", [
        "codex/gpt-6-luna",
      ]),
    ).not.toBeInstanceOf(SettingRefusal);
  });

  it("lets a Codex key use search and generator backups without overriding vision", () => {
    const ctx = context({
      route: { ...TEXT_ROUTE, provider: "codex", model: "gpt-6.2-astra" },
      credentials: {
        ...SIGNED_IN,
        codex: { apiKey: "fixture", models: ["gpt-6.2-astra"], installationId: "fixture" },
      },
      config: {
        ...DEFAULT_CONFIG,
        jobs: { imageGeneration: ["minimax"], webSearch: ["duckduckgo"] },
      },
    });
    expect(lineupOf(ctx, "job.imageParsing").native).toBe("active");
    for (const [id, provider] of [
      ["job.imageGeneration", "minimax"],
      ["job.webSearch", "duckduckgo"],
    ] as const) {
      const setting = lineupOf(ctx, id);
      expect(setting.native).toBeUndefined();
      expect(setting.uses.target?.provider.id).toBe(provider);
      expect(setting.fixed.map((entry) => entry.entry)).not.toContain("codex");
      expect(settingChange(ctx, id, ["codex"])).toBeInstanceOf(SettingRefusal);
    }
  });

  it("say why a job runs on nothing", () => {
    expect(lineupOf(context({ route: TEXT_ROUTE }), "job.dictation").uses).toEqual({
      index: -1,
      reason: "OpenAI Custom has no dictation.",
    });
  });

  it("offer the choices that follow the session and every signed-in provider that can do the job", () => {
    const generation = lineupOf(context(), "job.imageGeneration");
    expect(generation.follow.map((choice) => choice.entry)).toEqual(["session"]);
    expect(generation.fixed.map((choice) => choice.entry)).toEqual([
      "antigravity",
      "codex",
      "minimax",
    ]);
    const text = context({ route: TEXT_ROUTE });
    expect(lineupOf(text, "job.imageParsing").follow.map((choice) => choice.entry)).toEqual([
      "session",
      "session:cheapest",
      "session:strongest",
    ]);
    expect(
      lineupOf(context({ route: TEXT_ROUTE, credentials: {} }), "job.webSearch").fixed,
    ).toEqual([{ entry: "duckduckgo", label: "DuckDuckGo", status: "ready" }]);
  });

  it("show what a choice that follows the session gives each signed-in provider", () => {
    const cheapest = { ...DEFAULT_CONFIG, jobs: { imageParsing: ["session:cheapest"] } };
    const reading = lineupOf(context({ config: cheapest }), "job.imageParsing");
    expect(reading.byProvider.map((entry) => entry.uses?.label)).toEqual([
      "Gemini 4 Hydrogen · Antigravity",
      "GPT-6.3 Astra · Codex",
      "MiniMax M3.1 Flash · MiniMax",
      undefined,
    ]);
  });

  it("save a list under the jobs key, removing the key that held the job before", () => {
    const config = { ...DEFAULT_CONFIG, voiceProvider: "xai" as const };
    expect(change(context({ config }), "job.dictation", ["session", "codex"]).patch).toEqual({
      jobs: { dictation: ["session", "codex"] },
      voiceProvider: undefined,
    });
    expect(change(context({ config }), "job.dictation", null).patch).toEqual({
      jobs: undefined,
      voiceProvider: undefined,
    });
  });

  it("refuse a provider that cannot do the job, or a job that cannot follow that way, naming the setting", () => {
    expect(settingChange(context(), "job.dictation", ["deepseek"])).toMatchObject({
      settingId: "job.dictation",
      message: "DeepSeek cannot do dictation.",
    });
    expect(settingChange(context(), "job.dictation", ["session:cheapest"])).toMatchObject({
      message: "Dictation cannot follow the session that way.",
    });
    expect(
      settingChange(context(), "job.imageParsing", ["codex/placeholder-unknown"]),
    ).toBeInstanceOf(SettingRefusal);
  });

  it("offer no choice of the model that writes titles and short text, whatever an older build saved", () => {
    const saved = { ...DEFAULT_CONFIG, jobs: { text: ["codex/gpt-6-luna"] } };
    expect(find(context({ config: saved }), "job.text")).toBeUndefined();
    expect(settingChange(context({ config: saved }), "job.text", ["session"])).toBeInstanceOf(
      SettingRefusal,
    );
  });
});

describe("conversation devices and turn-taking", () => {
  const audioDevices = {
    inputs: [
      { id: "input-placeholder-built-in", name: "Built-in Microphone", isDefault: true },
      { id: "input-placeholder-headset", name: "Headset Microphone", isDefault: false },
    ],
    outputs: [{ id: "output-placeholder-built-in", name: "Built-in Speakers", isDefault: true }],
  };

  it("offers the system default and every listed device, for each direction", () => {
    expect(choiceOf(context({ audioDevices }), "voiceInputDevice")).toMatchObject({
      label: "Microphone",
      group: "Voice",
      value: "default",
      options: [
        { value: "default", label: "System default" },
        { value: "input-placeholder-built-in", label: "Built-in Microphone" },
        { value: "input-placeholder-headset", label: "Headset Microphone" },
      ],
    });
    expect(choiceOf(context({ audioDevices }), "voiceOutputDevice").options).toEqual([
      { value: "default", label: "System default" },
      { value: "output-placeholder-built-in", label: "Built-in Speakers" },
    ]);
    expect(choiceOf(context(), "voiceInputDevice").options).toEqual([
      { value: "default", label: "System default" },
    ]);
  });

  it("resolves an absent saved device to system default for microphone and speaker, and keeps a present one", () => {
    const absent = {
      ...DEFAULT_CONFIG,
      voiceInputDevice: "input-placeholder-gone",
      voiceOutputDevice: "output-placeholder-gone",
    };
    const absentMic = choiceOf(context({ config: absent, audioDevices }), "voiceInputDevice");
    expect(absentMic.value).toBe("default");
    expect(absentMic.current).toBeUndefined();
    const absentSpeaker = choiceOf(context({ config: absent, audioDevices }), "voiceOutputDevice");
    expect(absentSpeaker.value).toBe("default");
    expect(absentSpeaker.current).toBeUndefined();

    const present = {
      ...DEFAULT_CONFIG,
      voiceInputDevice: "input-placeholder-headset",
      voiceOutputDevice: "output-placeholder-built-in",
    };
    expect(choiceOf(context({ config: present, audioDevices }), "voiceInputDevice").value).toBe(
      "input-placeholder-headset",
    );
    expect(choiceOf(context({ config: present, audioDevices }), "voiceOutputDevice").value).toBe(
      "output-placeholder-built-in",
    );

    const reconnected = {
      ...audioDevices,
      inputs: [
        ...audioDevices.inputs,
        { id: "input-placeholder-gone", name: "Reconnected Microphone", isDefault: false },
      ],
    };
    expect(
      choiceOf(context({ config: absent, audioDevices: reconnected }), "voiceInputDevice").value,
    ).toBe("input-placeholder-gone");

    expect(
      change(context({ audioDevices }), "voiceInputDevice", "input-placeholder-headset").patch,
    ).toEqual({ voiceInputDevice: "input-placeholder-headset" });
    expect(change(context({ audioDevices }), "voiceOutputDevice", "default").patch).toEqual({
      voiceOutputDevice: undefined,
    });
    expect(
      settingChange(context(), "voiceInputDevice", "input-placeholder-headset"),
    ).toBeInstanceOf(SettingRefusal);
  });

  it("keeps the saved device when the device listing failed or is unavailable", () => {
    const saved = {
      ...DEFAULT_CONFIG,
      voiceInputDevice: "input-placeholder-headset",
      voiceOutputDevice: "output-placeholder-headset",
    };
    const failedMic = choiceOf(context({ config: saved, audioDevices: null }), "voiceInputDevice");
    expect(failedMic.value).toBe("input-placeholder-headset");
    expect(failedMic.current).toEqual({
      value: "input-placeholder-headset",
      label: "Saved device",
    });
    const failedSpeaker = choiceOf(
      context({ config: saved, audioDevices: null }),
      "voiceOutputDevice",
    );
    expect(failedSpeaker.value).toBe("output-placeholder-headset");
    expect(failedSpeaker.current).toEqual({
      value: "output-placeholder-headset",
      label: "Saved device",
    });
  });

  it("offers the three ways to take turns, full duplex by default", () => {
    const duplex = choiceOf(context(), "voiceDuplex");
    expect(duplex.value).toBe("full");
    expect(duplex.options.map((option) => option.value)).toEqual(["full", "half", "headphones"]);
    expect(change(context(), "voiceDuplex", "half").patch).toEqual({ voiceDuplex: "half" });
    expect(change(context(), "voiceDuplex", "full").patch).toEqual({ voiceDuplex: undefined });
  });

  it("offers the Codex call a language and, under it, that language's voices", () => {
    const language = choiceOf(callOn("codex"), "voiceLanguage");
    expect(language.options.map((option) => option.value)).toContain("pt-BR");
    expect(language.options.map((option) => option.value)).toContain("en-GB");
    const style = choiceOf(callOn("codex", { language: "PT-BR" }), "voiceStyle");
    expect(style.options.slice(1)).toEqual([
      { value: "rio", label: "Rio", description: "Warm, welcoming, and helpful" },
      { value: "viola", label: "Viola", description: "Light, spontaneous, and curious" },
    ]);
    const american = choiceOf(callOn("codex", { voiceLanguage: "en-US" }), "voiceStyle");
    expect(american.options.find((option) => option.value === "glimmer")?.label).toBe("Sol");
    expect(american.options.find((option) => option.value === "bubbie")).toEqual({
      value: "bubbie",
      label: "Bubbie",
    });
    expect(change(callOn("codex", { language: "PT-BR" }), "voiceStyle", "rio").patch).toEqual({
      voiceStyle: "rio",
    });
    expect(
      choiceOf(callOn("codex", { language: "PT-BR", voiceStyle: "glimmer" }), "voiceStyle").value,
    ).not.toBe("glimmer");
  });

  it("locks Codex calls at normal speed without replacing the saved preference", () => {
    const ctx = callOn("codex", { voiceSpeed: 1.5 });
    expect(choiceOf(ctx, "voiceSpeed")).toMatchObject({
      value: "1",
      options: [],
      current: { label: "1x" },
    });
    expect(settingChange(ctx, "voiceSpeed", "1.25")).toBeInstanceOf(SettingRefusal);
    expect(ctx.config.voiceSpeed).toBe(1.5);
  });

  it("offers Antigravity voice and speaking speed presets, storing defaults as undefined", () => {
    const voice = choiceOf(callOn("antigravity"), "antigravityVoice");
    expect(voice.label).toBe("Antigravity voice");
    expect(voice.value).toBe("Fola");
    expect(voice.options.map((option) => option.value)).toEqual([
      "Fola",
      "Arlo",
      "Cleo",
      "Finn",
      "Gero",
      "Lora",
      "Neno",
      "Olin",
      "Tari",
    ]);
    expect(change(callOn("antigravity"), "antigravityVoice", "Arlo").patch).toEqual({
      antigravityVoice: "Arlo",
    });
    expect(change(callOn("antigravity"), "antigravityVoice", "Fola").patch).toEqual({
      antigravityVoice: undefined,
    });
    expect(settingChange(callOn("antigravity"), "antigravityVoice", "Unknown")).toBeInstanceOf(
      SettingRefusal,
    );
    expect(
      choiceOf(callOn("antigravity", { antigravityVoice: "Retired" }), "antigravityVoice").value,
    ).toBe("Fola");

    const speed = choiceOf(callOn("antigravity"), "voiceSpeed");
    expect(speed.label).toBe("Speaking speed");
    expect(speed.group).toBe("Voice");
    expect(speed.value).toBe("1");
    expect(speed.options.map((option) => option.value)).toEqual(["0.75", "1", "1.25", "1.5"]);
    expect(change(callOn("antigravity"), "voiceSpeed", "1.5").patch).toEqual({
      voiceSpeed: 1.5,
    });
    expect(change(callOn("antigravity"), "voiceSpeed", "1").patch).toEqual({
      voiceSpeed: undefined,
    });
    expect(settingChange(callOn("antigravity"), "voiceSpeed", "3")).toBeInstanceOf(SettingRefusal);
    expect(choiceOf(callOn("antigravity", { voiceSpeed: 4 }), "voiceSpeed").value).toBe("1.5");
  });

  it("offers an Anthropic call the speeds the service opens one at, showing a faster stored one as the fastest", () => {
    const speed = choiceOf(callOn("anthropic"), "voiceSpeed");
    expect(speed.value).toBe("1");
    expect(speed.options.map((option) => option.value)).toEqual(["0.75", "1", "1.25", "1.5"]);
    expect(choiceOf(callOn("anthropic", { voiceSpeed: 2 }), "voiceSpeed").value).toBe("1.5");
    expect(change(callOn("anthropic"), "voiceSpeed", "1.5").patch).toEqual({ voiceSpeed: 1.5 });
  });

  it("offers an Anthropic call's spoken language, following the Language setting until one is chosen", () => {
    const followed = choiceOf(callOn("anthropic", { language: "PT-BR" }), "voiceLanguage");
    expect(followed.label).toBe("Spoken language");
    expect(followed.group).toBe("Voice");
    expect(followed.value).toBe("default");
    expect(followed.options[0]).toEqual({
      value: "default",
      label: "Default",
      description: "Portuguese (Brazil) (pt-BR), from the Language setting.",
    });
    expect(followed.options.slice(1, 4)).toEqual([
      { value: "en", label: "English", description: "en" },
      { value: "en-IN", label: "English (India)", description: "en-IN" },
      { value: "en-GB", label: "English (United Kingdom)", description: "en-GB" },
    ]);
    expect(
      choiceOf(callOn("anthropic", { language: "es-MX" }), "voiceLanguage").options[0]?.description,
    ).toBe("Mexican Spanish (es-MX), from the Language setting.");
    expect(
      choiceOf(callOn("anthropic", { language: "Portuguese" }), "voiceLanguage").options[0]
        ?.description,
    ).toBe("The Language setting is not a language tag, so the provider chooses.");
    expect(change(callOn("anthropic"), "voiceLanguage", "pt-BR").patch).toEqual({
      voiceLanguage: "pt-BR",
    });
    expect(change(callOn("anthropic"), "voiceLanguage", "default").patch).toEqual({
      voiceLanguage: undefined,
    });
    expect(settingChange(callOn("anthropic"), "voiceLanguage", "xx-unknown")).toBeInstanceOf(
      SettingRefusal,
    );
  });

  it("offers an Anthropic call every language the service lists, in its order and with its names", () => {
    const language = choiceOf(callOn("anthropic"), "voiceLanguage");
    expect(language.options).toHaveLength(58);
    expect(language.options[0]?.value).toBe("default");
    expect(language.options.at(-1)).toEqual({ value: "ur", label: "Urdu", description: "ur" });
    expect(language.options).toContainEqual({
      value: "pt-BR",
      label: "Portuguese (Brazil)",
      description: "pt-BR",
    });
    expect(language.options).toContainEqual({
      value: "zh-CN",
      label: "Chinese (Mandarin)",
      description: "zh-CN",
    });
    expect(language.options).toContainEqual({
      value: "arz",
      label: "Egyptian Arabic",
      description: "arz",
    });
  });

  it("keeps a stored spoken language that has no listed voices visible as the current choice", () => {
    const stored = choiceOf(callOn("anthropic", { voiceLanguage: "zu" }), "voiceLanguage");
    expect(stored.value).toBe("zu");
    expect(stored.current).toEqual({ value: "zu", label: "Zulu", description: "zu" });
  });

  it("lists under the spoken language only that language's voice styles", () => {
    const portuguese = choiceOf(callOn("anthropic", { language: "PT-BR" }), "voiceStyle");
    expect(portuguese.label).toBe("Voice style");
    expect(portuguese.help).toBe("The voice a call in Portuguese (Brazil) is spoken with.");
    expect(portuguese.value).toBe("default");
    expect(portuguese.options).toEqual([
      { value: "default", label: "Default" },
      { value: "clara", label: "Clara" },
      { value: "suave", label: "Suave" },
    ]);
    const english = choiceOf(
      callOn("anthropic", { language: "PT-BR", voiceLanguage: "en" }),
      "voiceStyle",
    );
    expect(english.options.map((option) => option.value)).toEqual([
      "default",
      "buttery",
      "airy",
      "mellow",
      "glassy",
      "rounded",
    ]);
    const ids = settingsFor(callOn("anthropic", { language: "PT-BR" })).map(
      (setting) => setting.id,
    );
    expect(ids.indexOf("voiceStyle")).toBe(ids.indexOf("voiceLanguage") + 1);
  });

  it("stores a voice style, clears it for the provider default, and shows none for another language's", () => {
    const portuguese = callOn("anthropic", { language: "PT-BR" });
    expect(change(portuguese, "voiceStyle", "suave").patch).toEqual({ voiceStyle: "suave" });
    expect(change(portuguese, "voiceStyle", "default").patch).toEqual({ voiceStyle: undefined });
    expect(settingChange(portuguese, "voiceStyle", "buttery")).toBeInstanceOf(SettingRefusal);
    expect(
      choiceOf(callOn("anthropic", { language: "PT-BR", voiceStyle: "suave" }), "voiceStyle").value,
    ).toBe("suave");
    expect(
      choiceOf(callOn("anthropic", { voiceLanguage: "en", voiceStyle: "suave" }), "voiceStyle")
        .value,
    ).toBe("default");
  });

  it("lists each spoken language's own voices under its service names", () => {
    const styles = (voiceLanguage: string) =>
      choiceOf(callOn("anthropic", { voiceLanguage }), "voiceStyle").options.slice(1);
    expect(styles("fr")).toEqual([
      { value: "douce", label: "Douce" },
      { value: "claire", label: "Claire" },
    ]);
    expect(styles("ja")).toEqual([
      { value: "maroyaka", label: "まろやか" },
      { value: "akarui", label: "明るい" },
    ]);
    expect(styles("am")).toEqual([
      { value: "c", label: "ለስላሳ" },
      { value: "b", label: "ግልጽ" },
    ]);
    expect(styles("en-GB").map((option) => option.value)).toEqual([
      "buttery",
      "airy",
      "mellow",
      "glassy",
      "rounded",
    ]);
  });

  it("lists under a language named without a region the voices of its first listed region", () => {
    const chinese = choiceOf(callOn("anthropic", { voiceLanguage: "zh" }), "voiceStyle");
    expect(chinese.help).toBe("The voice a call in Chinese is spoken with.");
    expect(chinese.options.slice(1)).toEqual(
      choiceOf(callOn("anthropic", { voiceLanguage: "zh-CN" }), "voiceStyle").options.slice(1),
    );
    const english = choiceOf(callOn("codex", { voiceLanguage: "en" }), "voiceStyle");
    expect(english.help).toBe("The voice a call in English is spoken with.");
    expect(english.options.slice(1)).toEqual(
      choiceOf(callOn("codex", { voiceLanguage: "en-US" }), "voiceStyle").options.slice(1),
    );
  });

  it("offers no voice style while the call's language is unknown or has no listed voices", () => {
    const ids = (ctx: SettingsContext) => settingsFor(ctx).map((setting) => setting.id);
    expect(ids(callOn("anthropic"))).toContain("voiceLanguage");
    expect(ids(callOn("anthropic"))).not.toContain("voiceStyle");
    expect(ids(callOn("anthropic", { voiceLanguage: "zu" }))).not.toContain("voiceStyle");
  });

  it("shows speaking speed for every call provider, and only the active provider's voice", () => {
    const ids = (ctx: SettingsContext) => settingsFor(ctx).map((setting) => setting.id);
    expect(ids(callOn("codex"))).toContain("voiceSpeed");
    expect(ids(callOn("codex"))).toContain("voiceLanguage");
    expect(ids(callOn("codex"))).not.toContain("antigravityVoice");
    expect(ids(callOn("antigravity"))).toContain("voiceSpeed");
    expect(ids(callOn("antigravity"))).toContain("antigravityVoice");
    expect(ids(callOn("antigravity"))).not.toContain("voiceLanguage");
    const anthropic = ids(
      context({ config: { ...DEFAULT_CONFIG, jobs: { voiceConversation: ["anthropic"] } } }),
    );
    expect(anthropic).toContain("voiceSpeed");
    expect(anthropic).not.toContain("antigravityVoice");
    expect(anthropic).toContain("voiceLanguage");
    expect(ids(callOn("codex", { language: "pt-BR" }))).toContain("voiceStyle");
    expect(ids(callOn("antigravity", { language: "pt-BR" }))).not.toContain("voiceLanguage");
    expect(ids(callOn("antigravity", { language: "pt-BR" }))).not.toContain("voiceStyle");
  });
});

describe("validation", () => {
  it("refuses a choice that is not offered now, naming the setting", () => {
    const refused = settingChange(context(), "workflowSizeGuideline", "huge");
    expect(refused).toBeInstanceOf(SettingRefusal);
    expect(refused).toMatchObject({ settingId: "workflowSizeGuideline" });
  });

  it("refuses a value of the wrong kind", () => {
    expect(settingChange(context(), "autoCompact", "yes")).toMatchObject({
      settingId: "autoCompact",
      message: "Auto-compact is either on or off.",
    });
    expect(settingChange(context(), "language", 7)).toMatchObject({
      message: "Language takes text.",
    });
  });

  it("takes language as one trimmed line, and an empty one as the default", () => {
    expect(settingChange(context(), "language", "Fixture\nline")).toMatchObject({
      settingId: "language",
      message: "Language is a single line of text.",
    });
    expect(change(context(), "language", "  Fixturese ").patch).toEqual({
      language: "Fixturese",
    });
    expect(change(context(), "language", " ").patch).toEqual({ language: undefined });
  });

  it("refuses a setting that is not offered", () => {
    expect(settingChange(context(), "editorMode", "vim")).toMatchObject({
      settingId: "editorMode",
    });
    expect(settingChange(context(), "fastMode.codex", true)).toBeInstanceOf(SettingRefusal);
  });
});

describe("writes", () => {
  it("names what an open session applies at once", () => {
    expect(change(context(), "multiProvider", true)).toEqual({
      id: "multiProvider",
      patch: { multiProvider: true },
      scope: { kind: "user" },
      effect: { kind: "multiProvider", enabled: true },
    });
  });

  it("returns the workflow size to its default", () => {
    const config = { ...DEFAULT_CONFIG, workflowSizeGuideline: "large" as const };
    expect(change(context({ config }), "workflowSizeGuideline", "default").patch).toEqual({
      workflowSizeGuideline: undefined,
    });
  });

  const roots: string[] = [];
  const saved = process.env.OTHERSIDE_CONFIG_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = saved;
    for (const root of roots.splice(0)) removeScratch(root);
  });

  it("saves user settings, and the output style in the session's directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "fixture-settings-"));
    roots.push(root);
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const directory = join(root, "workspace");
    const inDirectory = context({ directory });
    await saveSettingChange(change(inDirectory, "language", "Fixturese"));
    await saveSettingChange(change(inDirectory, "outputStyle", "Fixture"));
    expect(loadConfigSync().language).toBe("Fixturese");
    expect(loadConfigSync().outputStyle).not.toBe("Fixture");
    expect(
      JSON.parse(readFileSync(join(directory, ".otherside/settings.local.json"), "utf8")),
    ).toMatchObject({ outputStyle: "Fixture" });
    await saveSettingChange(change(inDirectory, "language", ""));
    expect(loadConfigSync().language).toBeUndefined();
  });

  it("saves the output style as the user's own without a session directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "fixture-settings-"));
    roots.push(root);
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const styled = change(context(), "outputStyle", "Fixture");
    expect(styled.scope).toEqual({ kind: "user" });
    await saveSettingChange(styled);
    expect(loadConfigSync().outputStyle).toBe("Fixture");
  });
});
