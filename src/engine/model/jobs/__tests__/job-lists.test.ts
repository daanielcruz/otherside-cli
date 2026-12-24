import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOB_IDS, jobList, jobListPatch } from "@/engine/model/jobs/jobs.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import { applySettingPatch } from "@/engine/settings/index.ts";
import {
  configPath,
  DEFAULT_CONFIG,
  loadConfigSync,
  normalizeConfig,
  updateConfig,
} from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let savedConfigDir: string | undefined;
let configDir: string;

beforeAll(() => {
  bootstrapLlmApiRegistry();
});

beforeEach(() => {
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), "otherside-job-lists-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(configDir);
});

const TODAYS_FILE = {
  defaultProvider: "anthropic",
  defaultModel: "claude-opus-5-5",
  fallbackProvider: "codex",
  fallbackModel: "gpt-6-astra",
  voiceProvider: "xai",
  imageGenProvider: "off",
  webSearchFallbackProvider: "kimi",
  imageParserProvider: "codex",
  imageParserModel: "gpt-6-astra",
};

describe("job lists", () => {
  it("reads each job's list from the keys that held it when the jobs key is absent", () => {
    const config = normalizeConfig(TODAYS_FILE as never);
    expect(jobList("dictation", config)).toEqual(["xai"]);
    expect(jobList("imageGeneration", config)).toEqual([]);
    expect(jobList("webSearch", config)).toEqual(["session", "kimi"]);
    expect(jobList("imageParsing", config)).toEqual(["session", "codex/gpt-6-astra"]);
  });

  it("keeps a short text list an older build saved without any job reading it", () => {
    const config = normalizeConfig({
      jobs: { text: ["deepseek/deepseek-flash"], webSearch: ["kimi"] },
    } as never);
    expect(config.jobs?.text).toEqual(["deepseek/deepseek-flash"]);
    expect(jobList("webSearch", config)).toEqual(["kimi"]);
    expect(JOB_IDS).not.toContain("text" as never);
  });

  it("reads the built-in lists from a file that sets none of them", () => {
    const config = normalizeConfig({});
    expect(jobList("dictation", config)).toEqual(["session"]);
    expect(jobList("imageGeneration", config)).toEqual(["session"]);
    expect(jobList("webSearch", config)).toEqual(["session", "duckduckgo"]);
    expect(jobList("imageParsing", config)).toEqual(["session"]);
  });

  it("prefers a saved list over the older key", () => {
    const config = normalizeConfig({
      ...TODAYS_FILE,
      jobs: { dictation: ["session", "codex"] },
    } as never);
    expect(jobList("dictation", config)).toEqual(["session", "codex"]);
  });

  it("drops a malformed entry and keeps the rest of its list, and keeps a job it does not know", () => {
    const config = normalizeConfig({
      jobs: { dictation: ["session", 7, "", "codex", "codex"], laterJob: ["codex"], text: "x" },
    } as never);
    expect(config.jobs).toEqual({ dictation: ["session", "codex"], laterJob: ["codex"] });
  });

  it("writes a changed list under jobs and removes the older key in the same write, leaving the rest of the file", async () => {
    writeFileSync(configPath(), JSON.stringify(TODAYS_FILE));
    await updateConfig((current) =>
      applySettingPatch(
        current,
        jobListPatch("imageParsing", ["session", "xai/grok-4.6"], current),
      ),
    );
    const file = JSON.parse(readFileSync(configPath(), "utf8"));
    expect(file.jobs).toEqual({ imageParsing: ["session", "xai/grok-4.6"] });
    expect(file.imageParserProvider).toBeUndefined();
    expect(file.imageParserModel).toBeUndefined();
    expect(file.voiceProvider).toBe("xai");
    expect(file.fallbackProvider).toBe("codex");
    expect(jobList("imageParsing", loadConfigSync())).toEqual(["session", "xai/grok-4.6"]);
  });

  it("returns a job to its built-in list and drops an empty jobs key", () => {
    const config = {
      ...DEFAULT_CONFIG,
      jobs: { dictation: ["codex"] },
      voiceProvider: "xai" as const,
    };
    const patch = jobListPatch("dictation", null, config);
    expect(patch).toEqual({ jobs: undefined, voiceProvider: undefined });
  });
});
