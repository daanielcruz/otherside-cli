import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigSync, updateConfig } from "@/kernel/config/config.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

describe("pluginFavorites config key", () => {
  let isolatedEnv: IsolatedTestEnv | undefined;
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "otherside-plugin-favorites-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  it("persists canonical plugin identities across a config reload", async () => {
    await updateConfig((cfg) => {
      cfg.pluginFavorites = ["zeta@claude-plugins-official", "alpha@claude-plugins-official"];
    });

    const reloaded = loadConfigSync();
    expect(reloaded.pluginFavorites).toEqual([
      "zeta@claude-plugins-official",
      "alpha@claude-plugins-official",
    ]);
  });
});
