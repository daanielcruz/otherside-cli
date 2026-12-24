import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { configPath, loadConfigSync, updateConfig } from "../config.ts";

let oldConfigDir: string | undefined;
let testConfigDir: string;

beforeEach(() => {
  oldConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  testConfigDir = mkdtempSync(join(tmpdir(), "otherside-settings-write-"));
  process.env.OTHERSIDE_CONFIG_DIR = testConfigDir;
});

afterEach(() => {
  if (oldConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = oldConfigDir;
  removeScratch(testConfigDir);
});

function settingsText(settings: Record<string, unknown>): string {
  return `${JSON.stringify(settings, null, 2)}\n`;
}

const documentedHooks = {
  Stop: [
    {
      matcher: "",
      hooks: [{ type: "command", command: "notify-send done", timeout: 10 }],
    },
  ],
  PreToolUse: [
    {
      matcher: "Bash",
      hooks: [
        { type: "command", command: "./check-bash.sh" },
        { type: "command", command: "./log-bash.sh", timeout: 5 },
      ],
    },
  ],
};

describe("saving a setting", () => {
  it("leaves a hooks block in the documented shape exactly as written", async () => {
    const written = { hooks: documentedHooks, verbose: false };
    writeFileSync(configPath(), settingsText(written));

    await updateConfig((cfg) => {
      cfg.verbose = true;
    });

    expect(readFileSync(configPath(), "utf8")).toBe(settingsText({ ...written, verbose: true }));
    expect(loadConfigSync().hooks?.stop).toEqual([
      { matcher: "", command: "notify-send done", timeout: 10 },
    ]);
  });

  it("writes no setting the file did not hold and keeps the ones the loader reads differently", async () => {
    const written = {
      imageGen: true,
      orchestrationMode: "not-a-mode",
      enabledPlugins: { "kept@market": true, "odd@market": "yes" },
      dictationLanguage: "pt",
      unknownSetting: { nested: [1, 2] },
    };
    writeFileSync(configPath(), settingsText(written));

    await updateConfig((cfg) => {
      cfg.language = "Japanese";
    });

    expect(readFileSync(configPath(), "utf8")).toBe(
      settingsText({ ...written, language: "Japanese" }),
    );
  });

  it("removes a setting the change deletes", async () => {
    writeFileSync(configPath(), settingsText({ language: "Japanese", verbose: true }));

    await updateConfig((cfg) => {
      delete cfg.language;
    });

    expect(readFileSync(configPath(), "utf8")).toBe(settingsText({ verbose: true }));
  });

  it("reads an earlier routing mode as Multi-provider and drops the old key when it changes", async () => {
    writeFileSync(configPath(), settingsText({ orchestrationMode: "default", verbose: true }));
    expect(loadConfigSync().multiProvider).toBe(true);

    await updateConfig((cfg) => {
      cfg.verbose = false;
    });
    expect(readFileSync(configPath(), "utf8")).toBe(
      settingsText({ orchestrationMode: "default", verbose: false }),
    );

    await updateConfig((cfg) => {
      cfg.multiProvider = false;
    });
    expect(readFileSync(configPath(), "utf8")).toBe(
      settingsText({ verbose: false, multiProvider: false }),
    );
    expect(loadConfigSync().multiProvider).toBe(false);
  });

  it("reads legacy antigravityVoiceSpeed as voiceSpeed and drops the old key when speed changes", async () => {
    writeFileSync(configPath(), settingsText({ antigravityVoiceSpeed: 1.5, verbose: true }));
    expect(loadConfigSync().voiceSpeed).toBe(1.5);

    await updateConfig((cfg) => {
      cfg.voiceSpeed = 1.25;
    });
    expect(readFileSync(configPath(), "utf8")).toBe(
      settingsText({ verbose: true, voiceSpeed: 1.25 }),
    );
    expect(loadConfigSync().voiceSpeed).toBe(1.25);
  });

  it("reads a stored codexVoice as the voice style and drops the old key when the style changes", async () => {
    writeFileSync(configPath(), settingsText({ codexVoice: "rio", verbose: true }));
    expect(loadConfigSync().voiceStyle).toBe("rio");

    await updateConfig((cfg) => {
      cfg.voiceStyle = "viola";
    });
    expect(readFileSync(configPath(), "utf8")).toBe(
      settingsText({ verbose: true, voiceStyle: "viola" }),
    );
  });

  it("prefers a stored voice style over a stored codexVoice", () => {
    writeFileSync(configPath(), settingsText({ codexVoice: "rio", voiceStyle: "suave" }));
    expect(loadConfigSync().voiceStyle).toBe("suave");
  });

  it("drops legacy antigravityVoiceSpeed when speed is reset to the default", async () => {
    writeFileSync(configPath(), settingsText({ antigravityVoiceSpeed: 1.5 }));
    expect(loadConfigSync().voiceSpeed).toBe(1.5);

    await updateConfig((cfg) => {
      delete cfg.voiceSpeed;
    });
    expect(readFileSync(configPath(), "utf8")).toBe(settingsText({}));
    expect(loadConfigSync().voiceSpeed).toBeUndefined();
  });

  it("prefers voiceSpeed over legacy antigravityVoiceSpeed when both are stored", () => {
    writeFileSync(configPath(), settingsText({ antigravityVoiceSpeed: 1.5, voiceSpeed: 1.75 }));
    expect(loadConfigSync().voiceSpeed).toBe(1.75);
  });
});
