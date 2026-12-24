import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  credentialsPath,
  credentialsSnapshot,
  deleteFor,
  firstLoggedProvider,
  hasCredentialSync,
  loadAll,
  loadFor,
  saveFor,
  type XaiTokens,
} from "../credentials.ts";

describe("credentials storage", () => {
  const testConfigDir = join(
    tmpdir(),
    `otherside-test-config-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  let originalConfigDir: string | undefined;

  beforeEach(() => {
    originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = testConfigDir;
  });

  afterEach(() => {
    if (originalConfigDir !== undefined) {
      process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
    } else {
      delete process.env.OTHERSIDE_CONFIG_DIR;
    }
    try {
      removeScratch(testConfigDir);
    } catch {}
  });

  it("reads Z.AI accounts under glm without rewriting the stored keys", async () => {
    const main = { apiKey: "fixture-main" };
    const extra = { next: 2, entries: { second: { credential: { apiKey: "fixture-extra" } } } };
    const stored = { glm: main, extraSignIns: { glm: extra } };
    fs.mkdirSync(testConfigDir, { recursive: true });
    fs.writeFileSync(credentialsPath(), JSON.stringify(stored), { mode: 0o600 });
    expect(await loadFor("zai")).toEqual(main);
    expect(credentialsSnapshot()).toEqual({ zai: main, extraSignIns: { zai: extra } });
    expect(firstLoggedProvider(await loadAll())).toBe("zai");
    expect(fs.readFileSync(credentialsPath(), "utf8")).toBe(JSON.stringify(stored));
    const other = { apiKey: "fixture-other" };
    await saveFor("anthropic", other);
    expect(JSON.parse(fs.readFileSync(credentialsPath(), "utf8"))).toEqual({
      ...stored,
      anthropic: other,
    });
    await deleteFor("zai");
    expect(await loadFor("zai")).toBeNull();
    expect((await loadAll()).extraSignIns).toEqual({ zai: extra });
  });

  it("stores a new Z.AI sign-in under its canonical id", async () => {
    const credential = { apiKey: "fixture-main" };
    await saveFor("zai", credential);
    expect(JSON.parse(fs.readFileSync(credentialsPath(), "utf8"))).toEqual({ zai: credential });
  });

  it("preserves both providers when saves finish in the same millisecond", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await Promise.all([
        saveFor("xai", {
          accessToken: "test-access",
          refreshToken: "test-refresh",
          expiresAt: 4e12,
        }),
        saveFor("anthropic", { apiKey: "test-api-key" }),
      ]);
      const bundle = await loadAll();
      expect(bundle.xai?.accessToken).toBe("test-access");
      expect(bundle.anthropic).toEqual({ apiKey: "test-api-key" });
    } finally {
      clock.mockRestore();
    }
  });

  it("uses unique private temporary files for saves and deletes in the same millisecond", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(Date.now());
    const write = spyOn(fs, "writeFileSync");
    try {
      await saveFor("anthropic", { apiKey: "test-api-key" });
      await deleteFor("anthropic");
      const paths = write.mock.calls
        .map(([path]) => String(path))
        .filter((path) => path.startsWith(`${credentialsPath()}.tmp.`));
      expect(paths).toHaveLength(2);
      expect(new Set(paths).size).toBe(2);
      expect(
        paths.every((path) => path.startsWith(`${credentialsPath()}.tmp.${process.pid}.`)),
      ).toBe(true);
      if (process.platform !== "win32")
        expect(fs.statSync(credentialsPath()).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(testConfigDir)).toEqual(["credentials.json"]);
    } finally {
      write.mockRestore();
      clock.mockRestore();
    }
  });

  it("serializes deleting one provider with saving another", async () => {
    await saveFor("anthropic", { apiKey: "test-api-key" });
    await Promise.all([
      deleteFor("anthropic"),
      saveFor("xai", { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: 4e12 }),
    ]);
    const bundle = await loadAll();
    expect(bundle.anthropic).toBeUndefined();
    expect(bundle.xai?.accessToken).toBe("test-access");
  });

  it("does not poison later writes after a cancelled save", async () => {
    const controller = new AbortController();
    controller.abort();
    const writes = await Promise.allSettled([
      saveFor("anthropic", { apiKey: "test-api-key" }, controller.signal),
      saveFor("xai", { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: 4e12 }),
    ]);
    expect(writes.map((write) => write.status)).toEqual(["rejected", "fulfilled"]);
    expect((await loadAll()).anthropic).toBeUndefined();
    expect((await loadAll()).xai?.accessToken).toBe("test-access");
  });

  it("ignores unknown credentials for routing and preserves them on save", async () => {
    const path = credentialsPath();
    const mockGrokTokens = {
      accessToken: "mock-access-token",
      refreshToken: "mock-refresh-token",
      expiresAt: Date.now() + 100000,
    };
    const fs = require("node:fs");
    fs.mkdirSync(testConfigDir, { recursive: true });
    fs.writeFileSync(path, JSON.stringify({ grok: mockGrokTokens }, null, 2), "utf8");

    const loaded = await loadAll();
    expect(firstLoggedProvider(loaded)).toBeNull();
    expect(await loadFor("anthropic")).toBeNull();
    expect(loaded.xai).toBeUndefined();
    expect((loaded as Record<string, unknown>).grok).toEqual(mockGrokTokens);

    const diskContent = JSON.parse(fs.readFileSync(path, "utf8"));
    expect(diskContent.xai).toBeUndefined();
    expect(diskContent.grok).toEqual(mockGrokTokens);

    const updatedXaiTokens: XaiTokens = {
      ...mockGrokTokens,
      accessToken: "updated-access-token",
    };
    await saveFor("xai", updatedXaiTokens);

    const savedContent = JSON.parse(fs.readFileSync(path, "utf8"));
    expect(savedContent.xai).toEqual(updatedXaiTokens);
    expect(savedContent.grok).toEqual(mockGrokTokens);
  });

  it("serves the same snapshot until the file changes", async () => {
    await saveFor("anthropic", { apiKey: "test-api-key" });
    const first = credentialsSnapshot();
    expect(first.anthropic).toEqual({ apiKey: "test-api-key" });
    expect(credentialsSnapshot()).toBe(first);
    expect(hasCredentialSync("anthropic")).toBe(true);
    expect(credentialsSnapshot()).toBe(first);
  });

  it("re-reads the snapshot after a write and a delete", async () => {
    await saveFor("anthropic", { apiKey: "test-api-key" });
    const first = credentialsSnapshot();
    await saveFor("xai", {
      accessToken: "test-access",
      refreshToken: "test-refresh",
      expiresAt: 4e12,
    });
    const second = credentialsSnapshot();
    expect(second).not.toBe(first);
    expect(second.xai?.accessToken).toBe("test-access");
    expect(hasCredentialSync("xai")).toBe(true);
    await deleteFor("anthropic");
    expect(credentialsSnapshot().anthropic).toBeUndefined();
    expect(hasCredentialSync("anthropic")).toBe(false);
  });

  it("reads an absent or malformed file as empty", () => {
    expect(credentialsSnapshot()).toEqual({});
    fs.mkdirSync(testConfigDir, { recursive: true });
    fs.writeFileSync(credentialsPath(), "null");
    expect(credentialsSnapshot()).toEqual({});
    expect(hasCredentialSync("codex")).toBe(false);
  });
});
