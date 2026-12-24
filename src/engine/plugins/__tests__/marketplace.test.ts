import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeInstallPath, listPluginInstallations } from "@/engine/plugins/installations.ts";
import {
  addMarketplace,
  cacheDirFor,
  fetchMarketplace,
  getCachedManifest,
  listMarketplacePlugins,
} from "@/engine/plugins/marketplace.ts";
import { installMarketplacePlugin } from "@/engine/plugins/marketplace-install.ts";
import {
  detectSourceType,
  parseMarketplaceManifest,
} from "@/engine/plugins/marketplace-manifest.ts";
import { getKnownMarketplace } from "@/engine/plugins/marketplaces-store.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

describe("marketplace parse + detect", () => {
  it("parses a valid manifest", () => {
    const manifest = parseMarketplaceManifest({
      name: "my-mp",
      owner: { name: "tester" },
      plugins: [
        { name: "alpha", description: "a plugin", source: "./alpha" },
        { name: "beta", source: { source: "github", repo: "u/beta" } },
      ],
    });
    expect(manifest?.name).toBe("my-mp");
    expect(manifest?.plugins).toHaveLength(2);
    expect(manifest?.plugins[0]?.description).toBe("a plugin");
    expect(manifest?.plugins[1]?.source).toEqual({ source: "github", repo: "u/beta" });
  });
  it("rejects invalid input", () => {
    expect(parseMarketplaceManifest(null)).toBeNull();
    expect(parseMarketplaceManifest({ plugins: [] })).toBeNull();
    expect(parseMarketplaceManifest({ name: "x" })).toBeNull();
  });
  it("skips unsafe names and malformed sources", () => {
    const manifest = parseMarketplaceManifest({
      name: "mp",
      plugins: [
        { description: "no name" },
        { name: "../escape", source: "./bad" },
        { name: "broken", source: { source: "url" } },
        { name: "ok", source: "./ok" },
      ],
    });
    expect(manifest?.plugins.map((p) => p.name)).toEqual(["ok"]);
    expect(parseMarketplaceManifest({ name: "../escape", plugins: [] })).toBeNull();
  });
  it("accepts url and git-subdir sources", () => {
    const sources = [
      { source: "url", url: "https://example.com/repo" },
      { source: "git-subdir", url: "owner/repo", path: "plugins/nested" },
    ] as const;
    const manifest = parseMarketplaceManifest({
      name: "mp",
      plugins: sources.map((source, index) => ({ name: `plugin-${index}`, source })),
    });
    expect(manifest?.plugins.map((plugin) => plugin.source)).toEqual([...sources]);
  });
  it("classifies sources", () => {
    expect(detectSourceType("owner/repo")).toBe("github");
    expect(detectSourceType("https://example.com/x.git")).toBe("git");
    expect(detectSourceType("git@github.com:o/r.git")).toBe("git");
    expect(detectSourceType("/abs/path")).toBe("file");
    expect(detectSourceType("./relative")).toBe("file");
  });
});

describe("marketplace file-source end-to-end", () => {
  let configDir: string;
  let mpDir: string;
  let isolatedEnv: IsolatedTestEnv | undefined;
  const mpName = "local-marketplace";
  const pluginName = "alpha";
  const manifest = (strict = true) => ({
    name: mpName,
    owner: { name: "tester" },
    plugins: [{ name: pluginName, description: "alpha plugin", source: `./${pluginName}`, strict }],
  });
  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "plugins-marketplace-"));
    mpDir = join(configDir, "local-marketplace");
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    mkdirSync(join(mpDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(mpDir, pluginName), { recursive: true });
    writeFileSync(join(mpDir, ".claude-plugin", "marketplace.json"), JSON.stringify(manifest()));
    writeFileSync(
      join(mpDir, pluginName, "plugin.json"),
      JSON.stringify({ name: pluginName, version: "1.0.0" }),
    );
  });
  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });
  it("adds a file marketplace and persists it", async () => {
    expect(await addMarketplace(mpDir)).toMatchObject({ ok: true, name: mpName, count: 1 });
    expect(getKnownMarketplace(mpName)?.sourceType).toBe("file");
  });
  it("lists entries from the cached manifest", async () => {
    await addMarketplace(mpDir);
    expect(listMarketplacePlugins(mpName).map((p) => p.name)).toEqual([pluginName]);
  });
  it("reads an unavailable catalog without cloning it", () => {
    expect(listMarketplacePlugins("claude-plugins-official")).toEqual([]);
    expect(existsSync(join(configDir, "plugins", "marketplaces", "claude-plugins-official"))).toBe(
      false,
    );
  });
  it("copies the plugin into its installation", async () => {
    await addMarketplace(mpDir);
    expect(await installMarketplacePlugin(mpName, pluginName)).toMatchObject({
      success: true,
      pluginName,
    });
    expect(
      existsSync(join(activeInstallPath(pluginName, "user", mpName, "1.0.0"), "plugin.json")),
    ).toBe(true);
  });
  it("installs a non-strict manifestless plugin with generated metadata", async () => {
    rmSync(join(mpDir, pluginName, "plugin.json"));
    writeFileSync(
      join(mpDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify(manifest(false)),
    );
    await addMarketplace(mpDir);
    const result = await installMarketplacePlugin(mpName, pluginName);
    expect(result.success).toBe(true);
    expect(result.version).not.toBe("0.0.0");
    expect(
      existsSync(
        join(
          activeInstallPath(pluginName, "user", mpName, result.version ?? ""),
          ".claude-plugin",
          "plugin.json",
        ),
      ),
    ).toBe(true);
  });
  it("rejects another install in the same scope", async () => {
    await addMarketplace(mpDir);
    expect((await installMarketplacePlugin(mpName, pluginName)).success).toBe(true);
    expect(await installMarketplacePlugin(mpName, pluginName)).toMatchObject({
      success: false,
      message: `Plugin '${pluginName}@${mpName}' is already installed. Use '/plugins' to manage existing plugins.`,
    });
    expect(
      listPluginInstallations()
        .filter((item) => item.identity === `${pluginName}@${mpName}`)
        .map((item) => item.scope),
    ).toEqual(["user"]);
  });
  it("preserves an existing install when replacement validation fails", async () => {
    await addMarketplace(mpDir);
    expect((await installMarketplacePlugin(mpName, pluginName)).success).toBe(true);
    const installedManifest = join(
      activeInstallPath(pluginName, "user", mpName, "1.0.0"),
      "plugin.json",
    );
    writeFileSync(join(mpDir, pluginName, "plugin.json"), "{ invalid json");
    expect((await installMarketplacePlugin(mpName, pluginName)).success).toBe(false);
    expect(existsSync(installedManifest)).toBe(true);
  });
  it("rejects sources that escape the marketplace", async () => {
    writeFileSync(
      join(mpDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: mpName, plugins: [{ name: pluginName, source: "../outside" }] }),
    );
    await addMarketplace(mpDir);
    const result = await installMarketplacePlugin(mpName, pluginName);
    expect(result.success).toBe(false);
    expect(result.message).toContain("escapes marketplace");
  });
  it("returns the parsed cached manifest", async () => {
    await addMarketplace(mpDir);
    expect(getCachedManifest(mpName)?.name).toBe(mpName);
  });
  it("fails for unknown plugins", async () => {
    await addMarketplace(mpDir);
    expect((await installMarketplacePlugin(mpName, "no-such-plugin")).success).toBe(false);
  });
  it("yields to input timers while materializing a payload", async () => {
    for (let index = 0; index < 100; index++)
      writeFileSync(join(mpDir, pluginName, `file-${index}`), "content");
    await addMarketplace(mpDir);
    let timerRan = false;
    const timer = setTimeout(() => {
      timerRan = true;
    }, 0);
    try {
      expect((await installMarketplacePlugin(mpName, pluginName)).success).toBe(true);
      expect(timerRan).toBe(true);
    } finally {
      clearTimeout(timer);
    }
  });
  it("preserves an existing cached checkout when fetchMarketplace fails to clone", async () => {
    const existing = cacheDirFor("broken-remote");
    mkdirSync(join(existing, ".claude-plugin"), { recursive: true });
    const sentinel = join(existing, ".claude-plugin", "marketplace.json");
    writeFileSync(sentinel, JSON.stringify({ name: "broken-remote", plugins: [] }));
    const res = await fetchMarketplace({
      name: "broken-remote",
      source: join(configDir, "missing-repo.git"),
      sourceType: "git",
      installLocation: existing,
      lastUpdated: "2026-01-01T00:00:00.000Z",
    });
    expect(res.manifest).toBeNull();
    expect(existsSync(sentinel)).toBe(true);
  });
});
