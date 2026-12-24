import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { loadCorpus, reloadPlugins } from "@/engine/corpus.ts";
import { readPluginConfiguration } from "@/engine/plugins/configuration.ts";
import {
  encodePluginPathSegment,
  listPluginInstallations,
  recordPluginInstallation,
} from "@/engine/plugins/installations.ts";
import { loadPluginsFromDirectories } from "@/engine/plugins/loader.ts";
import { addMarketplace } from "@/engine/plugins/marketplace.ts";
import { installMarketplacePlugin } from "@/engine/plugins/marketplace-install.ts";
import { listKnownMarketplaces } from "@/engine/plugins/marketplaces-store.ts";
import { gatherPluginMcpServers } from "@/engine/plugins/mcp.ts";
import { loadInstalledPluginState } from "@/engine/plugins/operations.ts";
import { clear, isRuntimeEnabled } from "@/engine/plugins/registry.ts";
import {
  enabledPluginsAtScope,
  pluginSettingsPath,
  readEnabledPlugins,
} from "@/engine/plugins/settings.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { runPluginCommand } from "../index.ts";
import type { PluginTerminalCommand } from "../types.ts";

const scratch = join(tmpdir(), "otherside-plugin-commands");
let root: string;
let config: string;
let marketplace: string;
let stdout = "";
let stderr = "";
let oldConfig: string | undefined;
let oldHome: string | undefined;
let oldCwd: string;
let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
let agentsBefore: ReturnType<typeof agentRegistry.snapshot>;
let skillsBefore: ReturnType<typeof skillRegistry.snapshot>;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function plugin(path: string, name = "sample", extra: Record<string, unknown> = {}): void {
  writeJson(join(path, ".claude-plugin/plugin.json"), {
    name,
    version: "1.0.0",
    description: "fixture",
    author: { name: "Fixture" },
    ...extra,
  });
  mkdirSync(join(path, "commands"), { recursive: true });
  writeFileSync(join(path, "commands/hello.md"), "---\ndescription: Hello\n---\nHello\n");
}
function market(path: string, name = "fixtures", names = ["sample"]): void {
  writeJson(join(path, ".claude-plugin/marketplace.json"), {
    name,
    owner: { name: "Fixture" },
    plugins: names.map((name) => ({ name, source: `./plugins/${name}` })),
  });
  for (const name of names) plugin(join(path, "plugins", name), name);
}
async function run(
  action: string,
  target?: string,
  options: PluginTerminalCommand["options"] = {},
  marketplace = false,
) {
  stdout = "";
  stderr = "";
  return runPluginCommand({ action, marketplace, positionals: target ? [target] : [], options });
}
function result(): Record<string, unknown> {
  return JSON.parse(stdout);
}
async function install(scope = "user"): Promise<void> {
  expect((await addMarketplace(marketplace)).ok).toBe(true);
  expect(await run("install", "sample@fixtures", { scope, json: true })).toBe(0);
}

beforeEach(() => {
  agentsBefore = agentRegistry.snapshot();
  skillsBefore = skillRegistry.snapshot();
  mkdirSync(scratch, { recursive: true });
  root = mkdtempSync(join(scratch, "plugins-"));
  config = join(root, "config");
  marketplace = join(root, "marketplace");
  oldConfig = process.env.OTHERSIDE_CONFIG_DIR;
  oldHome = process.env.HOME;
  oldCwd = getTrackedCwd();
  process.env.OTHERSIDE_CONFIG_DIR = config;
  process.env.HOME = join(root, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  mkdirSync(join(root, "project"), { recursive: true });
  setTrackedCwd(join(root, "project"));
  market(marketplace);
  clear();
  output = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  errors = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
});
afterEach(() => {
  agentRegistry.replaceSnapshot(agentsBefore);
  skillRegistry.replaceSnapshot(skillsBefore);
  output.mockRestore();
  errors.mockRestore();
  clear();
  if (oldConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = oldConfig;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  setTrackedCwd(oldCwd);
  removeScratch(root);
});

describe("plugin terminal operations", () => {
  it("scaffolds metadata and every component and auto-discovers the result", async () => {
    expect(
      await run("init", "new-plugin", {
        author: "Fixture",
        authorEmail: "fixture@example.invalid",
        description: "Created",
        with: ["skills", "agents", "hooks", "mcp", "lsp", "output-style", "channel"],
      }),
    ).toBe(0);
    const path = join(config, "skills/new-plugin");
    expect(
      JSON.parse(readFileSync(join(path, ".claude-plugin/plugin.json"), "utf8")),
    ).toMatchObject({
      name: "new-plugin",
      description: "Created",
      author: { name: "Fixture", email: "fixture@example.invalid" },
    });
    for (const file of [
      "SKILL.md",
      "skills/example/SKILL.md",
      "agents/example.md",
      "hooks/hooks.json",
      ".mcp.json",
      ".lsp.json",
      "server.ts",
      "package.json",
      "output-styles/new-plugin.md",
    ])
      expect(existsSync(join(path, file))).toBe(true);
    // Windows has no POSIX executable or owner/group permission bits.
    if (process.platform !== "win32")
      expect(statSync(join(path, "hooks-handlers/on-session-start.ts")).mode & 0o777).toBe(0o755);
    expect(loadPluginsFromDirectories([]).plugins.map((plugin) => plugin.source)).toContain(
      "new-plugin@skills-dir",
    );
    expect(stdout).toContain("Run /reload");
  });
  it("rejects unsafe names and unknown scaffold components", async () => {
    expect(await run("init", "../escape")).toBe(1);
    expect(await run("init", "good-name", { with: ["unknown"] })).toBe(1);
    expect(stdout).toContain("Unknown --with component");
    expect(existsSync(join(config, "skills/good-name"))).toBe(false);
  });
  it("refuses overwrite without force and preserves modes with force", async () => {
    expect(await run("init", "new-plugin", { author: "Fixture" })).toBe(0);
    const file = join(config, "skills/new-plugin/.claude-plugin/plugin.json");
    chmodSync(file, 0o640);
    expect(await run("init", "new-plugin")).toBe(1);
    expect(await run("init", "new-plugin", { author: "Changed", force: true })).toBe(0);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o640);
  });
  it("refuses scaffold symlink traversal even with force", async () => {
    mkdirSync(join(config, "skills"), { recursive: true });
    symlinkSync(marketplace, join(config, "skills/escape"));
    expect(await run("init", "escape", { force: true, author: "Fixture" })).toBe(1);
    expect(existsSync(join(marketplace, "SKILL.md"))).toBe(false);
  });
  it("validates a plugin with a structured JSON report", async () => {
    expect(
      await run("validate", join(marketplace, "plugins/sample"), { json: true, strict: true }),
    ).toBe(0);
    expect(result()).toMatchObject({
      success: true,
      strict: true,
      manifest: { type: "plugin", errors: [] },
    });
    expect(stderr).toBe("");
  });
  it("strict makes unknown fields and missing metadata fail", async () => {
    writeJson(join(root, "plugin.json"), { name: "sample", mystery: 1 });
    expect(await run("validate", join(root, "plugin.json"), { json: true })).toBe(0);
    expect(
      await run("validate", join(root, "plugin.json"), {
        json: true,
        strict: true,
      }),
    ).toBe(1);
    expect(result().success).toBe(false);
  });
  it("reports malformed manifests and missing paths as exit 1", async () => {
    writeFileSync(join(root, "plugin.json"), "{bad");
    expect(await run("validate", join(root, "plugin.json"), { json: true })).toBe(1);
    expect(JSON.stringify(result())).toContain("Failed to parse JSON");
    expect(await run("validate", join(root, "absent"), { json: true })).toBe(1);
    expect(JSON.stringify(result())).toContain("Path does not exist");
  });
  it("validates marketplace entries and duplicate names", async () => {
    writeJson(join(root, "marketplace.json"), {
      name: "bad-market",
      owner: { name: "Fixture" },
      plugins: [
        { name: "same", source: "./same" },
        { name: "same", source: "./same" },
      ],
    });
    expect(await run("validate", join(root, "marketplace.json"), { json: true })).toBe(1);
    expect(JSON.stringify(result())).toContain("Duplicate plugin name");
  });
  it("validates standalone components and rejects malformed frontmatter", async () => {
    mkdirSync(join(root, "skills/example"), { recursive: true });
    writeFileSync(join(root, "skills/example/SKILL.md"), "---\ninvalid\n---\nBody");
    expect(await run("validate", root, { json: true })).toBe(1);
    expect(result().manifest).toBe(null);
    expect(JSON.stringify(result())).toContain("malformed line");
  });
  it("rejects escaping manifest references", async () => {
    plugin(join(root, "bad"), "bad", { hooks: "../../outside.json" });
    expect(await run("validate", join(root, "bad"), { json: true })).toBe(1);
    expect(JSON.stringify(result())).toContain("escapes plugin directory");
  });
  it("lists an empty installation set without initializing interactive UI", async () => {
    expect(await run("list", undefined, { json: true })).toBe(0);
    expect(JSON.parse(stdout)).toEqual([]);
    expect(await run("list")).toBe(0);
    expect(stdout).toContain("otherside plugin install");
  });
  for (const scope of ["user", "project", "local"])
    it(`installs, enables and lists at ${scope} scope`, async () => {
      await install(scope);
      expect(result()).toMatchObject({
        command: "install",
        outcome: "ok",
        plugin: "sample@fixtures",
        pluginId: "sample@fixtures",
        scope,
      });
      expect(enabledPluginsAtScope(scope as "user" | "project" | "local")["sample@fixtures"]).toBe(
        true,
      );
      expect(await run("list", undefined, { json: true })).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject([{ id: "sample@fixtures", scope, enabled: true }]);
    });
  it("supports the same plugin installed in several scopes and scoped uninstall", async () => {
    await install("user");
    expect((await installMarketplacePlugin("fixtures", "sample", "project")).success).toBe(true);
    expect(listPluginInstallations()).toHaveLength(2);
    const original = listPluginInstallations().find((entry) => entry.scope === "user")!;
    expect(
      await run("uninstall", "sample@fixtures", {
        scope: "project",
        json: true,
      }),
    ).toBe(0);
    expect(listPluginInstallations()).toHaveLength(1);
    expect(enabledPluginsAtScope("user")["sample@fixtures"]).toBe(true);
    expect(enabledPluginsAtScope("project")["sample@fixtures"]).toBeUndefined();
    expect(existsSync(original.installPath)).toBe(true);
  });
  it("retains payloads while removing data unless keep-data is set", async () => {
    await install();
    const installation = listPluginInstallations()[0]!;
    const data = join(config, "plugins/data", encodePluginPathSegment("sample@fixtures"));
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "persist"), "data");
    expect(await run("uninstall", "sample", { json: true, keepData: true })).toBe(0);
    expect(result().keptData).toBe(true);
    expect(existsSync(data)).toBe(true);
    expect(existsSync(installation.installPath)).toBe(true);
    expect((await installMarketplacePlugin("fixtures", "sample")).success).toBe(true);
    expect(await run("uninstall", "sample", { json: true })).toBe(0);
    expect(existsSync(data)).toBe(false);
  });
  it("auto-detects enabled scope and respects a local override", async () => {
    await install("project");
    expect(await run("disable", "sample", { json: true, scope: "local" })).toBe(0);
    expect(result().scope).toBe("local");
    expect(readEnabledPlugins()["sample@fixtures"]).toBe(false);
    expect(await run("enable", "sample", { json: true })).toBe(0);
    expect(result().scope).toBe("local");
    expect(await run("enable", "sample", { json: true })).toBe(1);
    expect(result()).toMatchObject({
      alreadyInGoalState: true,
      failureCode: "already_in_goal_state",
    });
  });
  it("explains explicit lower-scope mismatches", async () => {
    await install("project");
    expect(await run("disable", "sample", { scope: "user", json: true })).toBe(1);
    expect(result()).toMatchObject({
      installedScope: "project",
      failureCode: "not_installed_at_scope",
    });
  });
  it("resolves explicit scopes before same-name marketplace ambiguity", async () => {
    await install("user");
    const second = join(root, "second");
    market(second, "second");
    expect((await addMarketplace(second)).ok).toBe(true);
    expect((await installMarketplacePlugin("second", "sample", "project")).success).toBe(true);

    expect(await run("disable", "sample", { json: true })).toBe(1);
    expect(result().failureCode).toBe("ambiguous_plugin");
    expect(await run("disable", "sample", { scope: "user", json: true })).toBe(0);
    expect(result()).toMatchObject({ pluginId: "sample@fixtures", scope: "user" });
    expect(enabledPluginsAtScope("user")["sample@fixtures"]).toBe(false);
    expect(enabledPluginsAtScope("project")["sample@second"]).toBe(true);
    expect(await run("disable", "sample", { json: true })).toBe(1);
    expect(result().failureCode).toBe("ambiguous_plugin");
    expect(await run("enable", "sample", { scope: "user", json: true })).toBe(0);
    expect(result()).toMatchObject({ pluginId: "sample@fixtures", scope: "user" });
    expect(enabledPluginsAtScope("project")["sample@second"]).toBe(true);
  });
  it("disables all across scopes and enforces all argument conflicts", async () => {
    await install("project");
    expect(await run("disable", undefined, { all: true, json: true })).toBe(0);
    expect(result()).toMatchObject({ command: "disable", all: true, outcome: "ok" });
    expect(readEnabledPlugins()["sample@fixtures"]).toBe(false);
    expect(await run("disable", "sample", { all: true })).toBe(1);
    expect(stderr).toContain("Cannot use --all");
    expect(await run("disable", undefined, { all: true, scope: "user" })).toBe(1);
    expect(await run("disable")).toBe(1);
  });
  it("updates at detected scope and reports no-op updates", async () => {
    await install("project");
    expect(await run("update", "sample", { json: true })).toBe(0);
    expect(result()).toMatchObject({
      scope: "project",
      updateOutcome: "up_to_date",
      oldVersion: "1.0.0",
      newVersion: "1.0.0",
    });
    plugin(join(marketplace, "plugins/sample"), "sample", { version: "2.0.0" });
    expect(await run("update", "sample", { json: true })).toBe(0);
    expect(result()).toMatchObject({
      updateOutcome: "updated",
      oldVersion: "1.0.0",
      newVersion: "2.0.0",
    });
  });
  it("lists available cached marketplace plugins without network access", async () => {
    expect((await addMarketplace(marketplace)).ok).toBe(true);
    expect(await run("list", undefined, { json: true, available: true })).toBe(0);
    expect(result()).toMatchObject({
      installed: [],
      available: [{ pluginId: "sample@fixtures", marketplaceName: "fixtures" }],
    });
  });
  it("reports ambiguous marketplace and installation targets", async () => {
    await install();
    const second = join(root, "second");
    market(second, "second");
    await addMarketplace(second);
    expect(await run("install", "sample", { json: true })).toBe(1);
    expect(result().message).toContain("multiple marketplaces");
    expect((await installMarketplacePlugin("second", "sample")).success).toBe(true);
    expect(await run("uninstall", "sample", { json: true })).toBe(1);
    expect(result().message).toContain("ambiguous");
  });
  for (const action of ["install", "uninstall", "enable", "disable", "update"])
    it(`returns a failed JSON result for missing ${action} targets`, async () => {
      expect(await run(action, "missing", { json: true })).toBe(1);
      expect(result()).toMatchObject({ command: action, outcome: "failed", plugin: "missing" });
      expect(stderr).toBe("");
    });
  it("rejects scope errors and prune/json without mutations", async () => {
    await install();
    expect(await run("uninstall", "sample", { scope: "invalid", json: true })).toBe(1);
    expect(result().message).toContain("Invalid scope");
    expect(await run("uninstall", "sample", { prune: true, json: true })).toBe(1);
    expect(result().message).toBe("--json cannot be used with --prune");
    expect(listPluginInstallations()).toHaveLength(1);
  });
  it("preserves settings modes and blocks malformed settings without losing data", async () => {
    await install();
    const file = pluginSettingsPath("user");
    chmodSync(file, 0o640);
    expect(await run("disable", "sample", { json: true })).toBe(0);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o640);
    writeFileSync(file, "{broken");
    expect(await run("uninstall", "sample", { json: true })).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("{broken");
    expect(listPluginInstallations()).toHaveLength(1);
  });
  it("installs from an explicit marketplace source", async () => {
    expect(await run("install", "sample", { marketplace, json: true })).toBe(0);
    expect(result().pluginId).toBe("sample@fixtures");
  });
});

describe("provenance, managed policy, and adopted plugins", () => {
  it("prune with manual provenance removes only the requested plugin", async () => {
    market(marketplace, "fixtures", ["sample", "manual"]);
    await addMarketplace(marketplace);
    expect((await installMarketplacePlugin("fixtures", "sample")).success).toBe(true);
    expect((await installMarketplacePlugin("fixtures", "manual")).success).toBe(true);
    expect(await run("uninstall", "sample", { prune: true })).toBe(1);
    expect(listPluginInstallations()).toHaveLength(2);
    expect(await run("uninstall", "sample", { prune: true, yes: true })).toBe(0);
    expect(listPluginInstallations().map((entry) => entry.pluginName)).toEqual(["manual"]);
    expect(stdout).toContain("No orphaned auto-installed dependencies to prune");
  });
  it("prunes only proven auto orphans and retains dependencies reachable from manual roots", async () => {
    market(marketplace, "fixtures", ["sample", "manual", "orphan", "needed", "transitive"]);
    plugin(join(marketplace, "plugins/sample"), "sample", { dependencies: ["orphan"] });
    plugin(join(marketplace, "plugins/manual"), "manual", { dependencies: ["needed"] });
    plugin(join(marketplace, "plugins/orphan"), "orphan", { dependencies: ["transitive"] });
    plugin(join(marketplace, "plugins/needed"), "needed", { dependencies: ["transitive"] });
    await addMarketplace(marketplace);
    for (const name of ["sample", "manual", "orphan", "needed", "transitive"])
      expect((await installMarketplacePlugin("fixtures", name)).success).toBe(true);
    for (const entry of listPluginInstallations())
      if (["orphan", "needed", "transitive"].includes(entry.pluginName))
        recordPluginInstallation({ ...entry, autoInstalled: true });
    expect(await run("uninstall", "sample", { prune: true, yes: true })).toBe(0);
    expect(
      listPluginInstallations()
        .map((entry) => entry.pluginName)
        .sort(),
    ).toEqual(["manual", "needed", "transitive"]);
    expect(stdout).toContain("Pruned 1 orphaned auto-installed dependency: orphan@fixtures");
  });
  it("protects managed plugin requirements and fails closed on malformed policy", async () => {
    await install();
    const settings = readFileSync(pluginSettingsPath("user"), "utf8");
    writeJson(join(config, "managed-settings.json"), {
      enabledPlugins: { "sample@fixtures": true },
    });
    expect(await run("disable", "sample", { json: true })).toBe(1);
    expect(result().message).toContain("required");
    expect(await run("uninstall", "sample", { json: true })).toBe(1);
    expect(listPluginInstallations()).toHaveLength(1);
    writeJson(join(config, "managed-settings.json"), {
      enabledPlugins: { "sample@fixtures": false },
    });
    expect(await run("enable", "sample", { json: true })).toBe(1);
    expect(result().message).toContain("blocked");
    writeFileSync(join(config, "managed-settings.json"), "{broken");
    expect(await run("disable", "sample", { json: true })).toBe(1);
    expect(readFileSync(pluginSettingsPath("user"), "utf8")).toBe(settings);
    expect(await run("update", "sample", { scope: "managed", json: true })).toBe(1);
    expect(result().message).toContain("administrator");
  });
  it("loads init agent and skill contributions without a bare duplicate and lists adoption", async () => {
    expect(await run("init", "adopted", { with: ["agents"], author: "Fixture" })).toBe(0);
    loadCorpus({ cwd: getTrackedCwd() });
    expect(agentRegistry.get("adopted:example")).toBeDefined();
    expect(skillRegistry.get("adopted:adopted")).toBeDefined();
    expect(skillRegistry.get("adopted")).toBeUndefined();
    expect(await run("list", undefined, { json: true })).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject([{ id: "adopted@skills-dir", enabled: true }]);
  });
});

describe("active plugin options", () => {
  it("applies typed config while keeping sensitive values out of settings and stdout", async () => {
    plugin(join(marketplace, "plugins/sample"), "sample", {
      userConfig: {
        greeting: { type: "string", title: "Greeting", description: "Greeting", required: true },
        retries: { type: "number", title: "Retries", description: "Retries", min: 1, max: 5 },
        enabled: { type: "boolean", title: "Enabled", description: "Enabled" },
        token: { type: "string", title: "Token", description: "Token", sensitive: true },
      },
      mcpServers: {
        fixture: {
          command: "fixture",
          args: ["${user_config.greeting}"],
          env: { TOKEN: "${user_config.token}" },
        },
      },
    });
    await addMarketplace(marketplace);
    expect(
      await run("install", "sample@fixtures", {
        json: true,
        config: ["greeting=hello", "retries=3", "enabled=false", "token=private-fixture-value"],
      }),
    ).toBe(0);
    expect(result().configApplied).toBe(true);
    expect(stdout).not.toContain("private-fixture-value");
    expect(readFileSync(pluginSettingsPath("user"), "utf8")).not.toContain("private-fixture-value");
    expect(readPluginConfiguration("sample@fixtures")).toMatchObject({
      greeting: "hello",
      retries: 3,
      enabled: false,
    });
    loadInstalledPluginState();
    expect(gatherPluginMcpServers()["plugin:sample:fixture"]).toMatchObject({
      args: ["hello"],
      env: { TOKEN: "private-fixture-value" },
    });
  });
  it("rejects malformed, unknown, missing and out-of-range config before installation", async () => {
    plugin(join(marketplace, "plugins/sample"), "sample", {
      userConfig: {
        count: {
          type: "number",
          title: "Count",
          description: "Count",
          required: true,
          min: 1,
          max: 3,
        },
      },
    });
    await addMarketplace(marketplace);
    for (const config of [[], ["bad"], ["unknown=value"], ["count=999"], ["count=nope"]]) {
      expect(await run("install", "sample@fixtures", { json: true, config })).toBe(1);
      expect(listPluginInstallations()).toHaveLength(0);
    }
  });
  it("checks directory submission metadata without changing ordinary validation", async () => {
    const path = join(marketplace, "plugins/sample");
    expect(await run("validate", path, { json: true })).toBe(0);
    expect(result()).toMatchObject({
      directory: {
        profile: null,
        findings: [
          { code: "README_MISSING" },
          { code: "LICENSE_MISSING" },
          { code: "ICON_MISSING" },
        ],
      },
    });
    expect(await run("validate", path, { json: true, profile: "directory" })).toBe(1);
    writeFileSync(
      join(path, "README.md"),
      "This fixture documents how to install configure and use the sample plugin safely. ".repeat(
        5,
      ),
    );
    writeFileSync(join(path, "LICENSE"), "MIT");
    expect(await run("validate", path, { json: true, profile: "directory" })).toBe(0);
    expect(
      await run("validate", path, {
        json: true,
        profile: "directory",
        strict: true,
      }),
    ).toBe(1);
    expect(result()).toMatchObject({
      directory: { failure: expect.any(String) },
    });
  });
  it("requires exact command consent and invalidates consent when the catalog changes", async () => {
    const marker = join(root, "ran with spaces");
    const payload = join(marketplace, "plugins/sample");
    const manifest = {
      name: "fixtures",
      owner: { name: "Fixture" },
      plugins: [
        {
          name: "sample",
          source: {
            source: "command",
            command:
              process.platform === "win32"
                ? `type nul > "${marker}" & echo ${payload}`
                : `touch '${marker}'; printf '%s\\n' '${payload}'`,
          },
        },
      ],
    };
    writeJson(join(marketplace, ".claude-plugin/marketplace.json"), manifest);
    await addMarketplace(marketplace);
    expect(await run("install", "sample@fixtures", { json: true })).toBe(1);
    const shown = result().shownCommand;
    if (
      !shown ||
      typeof shown !== "object" ||
      !("sha256" in shown) ||
      typeof shown.sha256 !== "string"
    )
      throw new Error("Expected command disclosure");
    expect(existsSync(marker)).toBe(false);
    const digest = shown.sha256;
    writeJson(join(marketplace, ".claude-plugin/marketplace.json"), {
      ...manifest,
      owner: { name: "Changed catalog" },
    });
    expect(
      await run("install", "sample@fixtures", {
        json: true,
        acceptCommand: digest,
      }),
    ).toBe(1);
    expect(existsSync(marker)).toBe(false);
    expect(await run("install", "sample@fixtures", { json: true, yes: true })).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(await run("update", "sample", { json: true, yes: true })).toBe(0);
  });
  it("accepts a matching disclosed command fingerprint", async () => {
    const payload = join(marketplace, "plugins/sample");
    writeJson(join(marketplace, ".claude-plugin/marketplace.json"), {
      name: "fixtures",
      plugins: [
        {
          name: "sample",
          source: {
            source: "command",
            command:
              process.platform === "win32" ? `echo ${payload}` : `printf '%s\\n' '${payload}'`,
          },
        },
      ],
    });
    await addMarketplace(marketplace);
    expect(await run("install", "sample@fixtures", { json: true })).toBe(1);
    const shown = result().shownCommand;
    if (
      !shown ||
      typeof shown !== "object" ||
      !("sha256" in shown) ||
      typeof shown.sha256 !== "string"
    )
      throw new Error("Expected command disclosure");
    expect(
      await run("install", "sample@fixtures", { json: true, acceptCommand: shown.sha256 }),
    ).toBe(0);
  });
  it("installs npm packages through a disposable registry without lifecycle scripts", async () => {
    const packageRoot = join(root, "npm/package");
    plugin(packageRoot, "npm-fixture");
    const marker = join(root, "script-ran");
    const lifecycleCommand =
      process.platform === "win32" ? `type nul > "${marker}"` : `touch '${marker}'`;
    writeJson(join(packageRoot, "package.json"), {
      name: "npm-fixture",
      version: "1.0.0",
      scripts: { prepare: lifecycleCommand, install: lifecycleCommand },
    });
    const archive = join(root, "fixture.tgz");
    execFileSync("tar", ["-czf", archive, "-C", join(root, "npm"), "package"]);
    const data = readFileSync(archive);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith(".tgz")) return new Response(data);
        return Response.json({
          name: "npm-fixture",
          "dist-tags": { latest: "1.0.0" },
          versions: {
            "1.0.0": {
              name: "npm-fixture",
              version: "1.0.0",
              dist: {
                tarball: `${url.origin}/fixture.tgz`,
                shasum: createHash("sha1").update(data).digest("hex"),
              },
            },
          },
        });
      },
    });
    try {
      expect(
        await run("install", "npm-fixture@npm", { registry: server.url.origin, json: true }),
        stdout,
      ).toBe(0);
      expect(result()).toMatchObject({ pluginId: "npm-fixture@npm", outcome: "ok" });
      expect(existsSync(marker)).toBe(false);
      expect(await run("update", "npm-fixture@npm", { json: true })).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(listKnownMarketplaces()).toHaveLength(0);
    } finally {
      server.stop(true);
    }
  }, 20_000);
  it("applies scoped state through corpus load and transactional reload", async () => {
    await install("project");
    expect(await run("disable", "sample", { scope: "local", json: true })).toBe(0);
    loadCorpus({ cwd: getTrackedCwd() });
    expect(isRuntimeEnabled("sample@fixtures")).toBe(false);
    expect(await run("enable", "sample", { scope: "local", json: true })).toBe(0);
    expect((await reloadPlugins({ refreshMcpTools: async () => {} })).ok).toBe(true);
    expect(isRuntimeEnabled("sample@fixtures")).toBe(true);
  });
});

describe("marketplace terminal operations", () => {
  it("adds, lists, updates and removes a disposable local marketplace", async () => {
    expect(await run("add", marketplace, { json: true }, true)).toBe(0);
    expect(result()).toMatchObject({ command: "marketplace-add", name: "fixtures", outcome: "ok" });
    expect(await run("list", undefined, { json: true }, true)).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject([
      { name: "fixtures", source: "directory", path: marketplace },
    ]);
    expect(await run("update", "fixtures", { json: true }, true)).toBe(0);
    expect(await run("update", undefined, { json: true }, true)).toBe(0);
    expect(await run("remove", "fixtures", { json: true }, true)).toBe(0);
    expect(listKnownMarketplaces()).toEqual([]);
    expect(existsSync(marketplace)).toBe(true);
  });
  it("keeps declarations independent across scopes and projects", async () => {
    expect(await run("add", marketplace, { scope: "project" }, true)).toBe(0);
    expect(await run("add", marketplace, { scope: "local" }, true)).toBe(0);
    expect(await run("remove", "fixtures", { scope: "project" }, true)).toBe(0);
    expect(listKnownMarketplaces()).toHaveLength(1);
    const previous = getTrackedCwd();
    setTrackedCwd(root);
    expect(listKnownMarketplaces()).toHaveLength(0);
    setTrackedCwd(previous);
    expect(await run("update", undefined, { json: true }, true)).toBe(0);
    expect(existsSync(pluginSettingsPath("user"))).toBe(false);
    expect(await run("remove", "fixtures", {}, true)).toBe(0);
    expect(listKnownMarketplaces()).toHaveLength(0);
  });
  it("rejects missing paths, malformed manifests, sparse local sources and unknown names", async () => {
    expect(await run("add", join(root, "absent"), { json: true }, true)).toBe(1);
    writeFileSync(join(marketplace, ".claude-plugin/marketplace.json"), "{broken");
    expect(await run("add", marketplace, { json: true }, true)).toBe(1);
    expect(await run("add", marketplace, { sparse: ["plugins"], json: true }, true)).toBe(1);
    expect(result().message).toContain("--sparse");
    expect(await run("remove", "missing", { json: true }, true)).toBe(1);
    expect(await run("update", "missing", { json: true }, true)).toBe(1);
  });
});
