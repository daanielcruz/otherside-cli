import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadCorpus } from "@/engine/corpus.ts";
import { listPluginInstallations } from "@/engine/plugins/installations.ts";
import { rewriteSavedPluginNames } from "@/engine/plugins/name-migration.ts";
import * as pluginRegistry from "@/engine/plugins/registry.ts";
import { getSnapshot } from "@/engine/plugins/state.ts";
import { loadOAuthRecord, patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import {
  type DemoHome,
  installDemo,
  openDemoHome,
  REMOTE_URL,
  writeUserSettings,
} from "./demo-plugin-fixture.ts";

const OLD_RULES = [
  "mcp__plugin_demo_acme_files__read",
  "mcp__plugin_demo_acme_files",
  "Skill(demo@acme:lint)",
  "Workflow(demo@acme:check)",
];
const NEW_RULES = [
  "mcp__plugin_demo_files__read",
  "mcp__plugin_demo_files",
  "Skill(demo:lint)",
  "Workflow(demo:check)",
];
const SIGN_IN = { token: { accessToken: "fixture-token", tokenType: "Bearer", obtainedAt: 1 } };

let home: DemoHome;

beforeEach(() => {
  home = openDemoHome();
});

afterEach(() => {
  home.close();
});

function projectFile(name: string): string {
  return join(home.project, ".otherside", name);
}

function writeProjectFile(name: string, content: string): void {
  mkdirSync(join(home.project, ".otherside"), { recursive: true });
  writeFileSync(projectFile(name), content);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function userFile(): string {
  return join(configRoot(), "settings.json");
}

function recordedFiles(): unknown {
  return readJson(join(configRoot(), "plugin-part-names.json")).files;
}

function load(): void {
  loadCorpus({ cwd: home.project });
}

describe("saved plugin names", () => {
  it("are rewritten once to the short form, keeping every other setting", async () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    writeUserSettings({
      permissions: { allow: OLD_RULES, deny: ["Bash(rm *)"] },
      disabledMcpServers: ["plugin:demo@acme:files"],
      skillStates: { "demo@acme:lint": "off" },
      skillUsageStats: { "demo@acme:lint": { usageCount: 2, lastUsedAt: 1 } },
      fixtureUnknown: { kept: true },
    });
    writeProjectFile(
      "settings.local.json",
      JSON.stringify({
        permissions: { ask: OLD_RULES },
        disabledMcpServers: ["plugin:demo@acme:files"],
        fixtureUnknown: 7,
      }),
    );
    const managed = JSON.stringify({ permissions: { deny: OLD_RULES } });
    writeFileSync(join(configRoot(), "managed-settings.json"), managed);
    await patchOAuthRecord("plugin:demo@acme:remote", SIGN_IN, REMOTE_URL);

    load();

    expect(readJson(userFile())).toEqual({
      permissions: { allow: NEW_RULES, deny: ["Bash(rm *)"] },
      disabledMcpServers: ["plugin:demo:files"],
      skillStates: { "demo:lint": "off" },
      skillUsageStats: { "demo:lint": { usageCount: 2, lastUsedAt: 1 } },
      fixtureUnknown: { kept: true },
    });
    expect(readJson(projectFile("settings.local.json"))).toEqual({
      permissions: { ask: NEW_RULES },
      disabledMcpServers: ["plugin:demo:files"],
      fixtureUnknown: 7,
    });
    expect(readFileSync(join(configRoot(), "managed-settings.json"), "utf8")).toBe(managed);
    expect(loadOAuthRecord("plugin:demo:remote", REMOTE_URL)).toEqual(SIGN_IN);
    expect(loadOAuthRecord("plugin:demo@acme:remote", REMOTE_URL)).toEqual({});
    expect(recordedFiles()).toEqual([
      userFile(),
      projectFile("settings.json"),
      projectFile("settings.local.json"),
    ]);

    const written = [userFile(), projectFile("settings.local.json")].map(
      (path) => statSync(path).mtimeMs,
    );
    load();
    expect(
      [userFile(), projectFile("settings.local.json")].map((path) => statSync(path).mtimeMs),
    ).toEqual(written);
  });

  it("keep a name whose short form another plugin holds, and say so", () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    installDemo("other", "2026-02-01T00:00:00.000Z", "other");
    const kept = ["mcp__plugin_demo_other_files__read", "Skill(demo@other:lint)"];
    writeUserSettings({ permissions: { allow: [...kept, "Skill(demo@acme:lint)"] } });

    load();

    expect(readJson(userFile())).toEqual({
      permissions: { allow: [...kept, "Skill(demo:lint)"] },
    });
    const notices = getSnapshot().errors.filter((error) => error.code === "PLUGIN_NAME_KEPT");
    expect(notices.map((notice) => [notice.pluginId, notice.path])).toEqual([
      ["demo@other", userFile()],
      ["demo@other", userFile()],
    ]);
    expect(notices[0]?.message).toContain(kept[0]);
  });

  it("skip a file that cannot be read and try it again on the next load", () => {
    installDemo("acme", "2026-01-01T00:00:00.000Z", "acme");
    load();
    const elsewhere = join(home.root, "elsewhere");
    const localFile = join(elsewhere, ".otherside", "settings.local.json");
    mkdirSync(join(elsewhere, ".otherside"), { recursive: true });
    writeFileSync(localFile, "{ not json");
    const rewrite = () =>
      rewriteSavedPluginNames(
        {
          cwd: elsewhere,
          entries: pluginRegistry.list(),
          enabled: new Set(pluginRegistry.list().map(({ pluginId }) => pluginId)),
          installations: listPluginInstallations(),
          sessionPluginDirs: [],
        },
        () => {},
      );

    rewrite();

    expect(readFileSync(localFile, "utf8")).toBe("{ not json");
    expect(recordedFiles()).not.toContain(localFile);

    writeFileSync(localFile, JSON.stringify({ permissions: { allow: OLD_RULES } }));
    rewrite();

    expect(readJson(localFile)).toEqual({ permissions: { allow: NEW_RULES } });
    expect(recordedFiles()).toContain(localFile);
  });
});
