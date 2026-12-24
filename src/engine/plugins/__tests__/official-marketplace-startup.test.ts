import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OFFICIAL_MARKETPLACE_NAME } from "@/engine/plugins/marketplaces-store.ts";
import {
  fetchOfficialMarketplaceMirror,
  MAX_ARCHIVE_BYTES,
  type MirrorFetch,
  OFFICIAL_MARKETPLACE_MIRROR_URL,
} from "@/engine/plugins/official-marketplace-mirror.ts";
import { installOfficialMarketplaceOnStartup } from "@/engine/plugins/official-marketplace-startup.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import {
  type IsolatedTestEnv,
  isolateTestEnv,
  restoreEnvVar,
} from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { buildZip } from "./zip-fixture.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const RACE_FILE_COUNT = 20;
/** A pid no live process can hold, for a lock left behind by a crashed session. */
const DEAD_PID = 2 ** 31 - 2;
const PREFIX = "marketplaces/claude-plugins-official/";
const HOUR_MS = 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
const MANIFEST = JSON.stringify({
  name: OFFICIAL_MARKETPLACE_NAME,
  plugins: [{ name: "example", source: "./plugins/example" }],
});

function mirrorArchive(): Uint8Array {
  return buildZip([
    { name: `${PREFIX}.claude-plugin/marketplace.json`, data: MANIFEST },
    { name: `${PREFIX}plugins/example/hooks/run.sh`, data: "#!/bin/sh\n", mode: 0o100755 },
    { name: `${PREFIX}plugins/`, data: "" },
    { name: "seed/elsewhere.txt", data: "not part of the install" },
  ]);
}

/** A mirror double: records every URL and answers from a fixed table. */
function mirror(routes: Record<string, () => Response>): { fetch: MirrorFetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      const route = routes[url];
      if (!route) throw new TypeError("fetch failed");
      return route();
    },
  };
}

function healthyMirror() {
  return mirror({
    [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(`${SHA}\n`),
    [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${SHA}.zip`]: () => new Response(mirrorArchive()),
  });
}

/** An archive whose every file names the SHA it shipped with. */
function taggedArchive(sha: string): Uint8Array {
  return buildZip([
    { name: `${PREFIX}.claude-plugin/marketplace.json`, data: MANIFEST },
    ...Array.from({ length: RACE_FILE_COUNT }, (_, index) => ({
      name: `${PREFIX}plugins/${sha}/file-${index}.txt`,
      data: sha,
    })),
  ]);
}

/** A mirror for one SHA whose archive is held back until `gate` opens. */
function gatedMirror(
  sha: string,
  gate: Promise<void>,
  onArchiveRequested: () => void,
): { fetch: MirrorFetch; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      if (url.endsWith("/latest")) return new Response(sha);
      onArchiveRequested();
      await gate;
      return new Response(taggedArchive(sha));
    },
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const offline: MirrorFetch = async () => {
  throw new TypeError("fetch failed");
};

describe("official marketplace startup install", () => {
  let isolatedEnv: IsolatedTestEnv | undefined;
  let previousOptOut: string | undefined;
  let configDir: string;
  let marketplacesDir: string;
  let installLocation: string;

  beforeEach(() => {
    previousOptOut = process.env.OTHERSIDE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL;
    delete process.env.OTHERSIDE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL;
    configDir = mkdtempSync(join(tmpdir(), "otherside-official-startup-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    marketplacesDir = join(configDir, "plugins", "marketplaces");
    installLocation = join(marketplacesDir, OFFICIAL_MARKETPLACE_NAME);
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    restoreEnvVar("OTHERSIDE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL", previousOptOut);
    removeScratch(configDir);
  });

  function installState() {
    return loadConfigSync().global?.officialMarketplaceInstall;
  }

  function registry(): Array<{ name: string; installLocation: string }> {
    const path = join(configDir, "plugins", "marketplaces.json");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  }

  /** The installed files and the SHA every one of them names; null when they disagree. */
  function installedContentSha(): string | null {
    const files = (readdirSync(installLocation, { recursive: true }) as string[]).filter((rel) =>
      rel.endsWith(".txt"),
    );
    const shas = new Set(files.map((rel) => readFileSync(join(installLocation, rel), "utf8")));
    return files.length === RACE_FILE_COUNT && shas.size === 1 ? [...shas][0]! : null;
  }

  function lockFile(): string {
    return join(marketplacesDir, `${OFFICIAL_MARKETPLACE_NAME}.install.lock`);
  }

  describe("concurrent installs", () => {
    it("two mirror downloads of different SHAs leave one archive's files under its own sentinel", async () => {
      mkdirSync(marketplacesDir, { recursive: true });
      for (let trial = 0; trial < 5; trial++) {
        removeScratch(installLocation);
        const gate = deferred();
        const bothRequested = deferred();
        let requested = 0;
        const onArchiveRequested = () => {
          requested += 1;
          if (requested === 2) bothRequested.resolve();
        };
        const first = gatedMirror(SHA, gate.promise, onArchiveRequested);
        const second = gatedMirror(OTHER_SHA, gate.promise, onArchiveRequested);
        const installs = Promise.all([
          fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, first.fetch),
          fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, second.fetch),
        ]);
        await bothRequested.promise;
        gate.resolve();
        await installs;

        const sentinel = readFileSync(join(installLocation, ".gcs-sha"), "utf8");
        expect(installedContentSha()).toBe(sentinel);
        const leftovers = readdirSync(marketplacesDir).filter(
          (name) => name !== OFFICIAL_MARKETPLACE_NAME,
        );
        expect(leftovers).toEqual([]);
      }
    });

    it("a second startup install while the first holds the lock skips without fetching or recording", async () => {
      const gate = deferred();
      const archiveRequested = deferred();
      const first = gatedMirror(SHA, gate.promise, archiveRequested.resolve);
      const firstInstall = installOfficialMarketplaceOnStartup({ fetch: first.fetch });
      await archiveRequested.promise;

      const second = gatedMirror(OTHER_SHA, Promise.resolve(), () => {});
      expect(
        await installOfficialMarketplaceOnStartup({
          fetch: second.fetch,
          isGitAvailable: async () => {
            throw new Error("git must not be consulted");
          },
        }),
      ).toEqual({ installed: false, skipped: true, reason: "in_progress" });
      expect(second.urls).toHaveLength(0);
      expect(installState()).toBeUndefined();

      gate.resolve();
      expect(await firstInstall).toEqual({ installed: true, skipped: false });
      expect(readFileSync(join(installLocation, ".gcs-sha"), "utf8")).toBe(SHA);
      expect(installedContentSha()).toBe(SHA);
      expect(existsSync(lockFile())).toBe(false);
    });

    it("a startup install after another finished does nothing", async () => {
      const first = gatedMirror(SHA, Promise.resolve(), () => {});
      await installOfficialMarketplaceOnStartup({ fetch: first.fetch });
      const second = gatedMirror(OTHER_SHA, Promise.resolve(), () => {});
      expect(await installOfficialMarketplaceOnStartup({ fetch: second.fetch })).toMatchObject({
        reason: "already_installed",
      });
      expect(second.urls).toHaveLength(0);
      expect(installedContentSha()).toBe(SHA);
    });

    it("skips quietly while a live session holds the lock", async () => {
      mkdirSync(marketplacesDir, { recursive: true });
      writeFileSync(lockFile(), JSON.stringify({ owner: "other-session", pid: process.pid }));
      const { fetch, urls } = healthyMirror();
      expect(await installOfficialMarketplaceOnStartup({ fetch })).toMatchObject({
        reason: "in_progress",
      });
      expect(urls).toHaveLength(0);
      expect(installState()).toBeUndefined();
      expect(existsSync(lockFile())).toBe(true);
    });

    it("takes over a lock left by a session that has exited", async () => {
      mkdirSync(marketplacesDir, { recursive: true });
      writeFileSync(lockFile(), JSON.stringify({ owner: "crashed-session", pid: DEAD_PID }));
      const { fetch } = healthyMirror();
      expect(await installOfficialMarketplaceOnStartup({ fetch })).toEqual({
        installed: true,
        skipped: false,
      });
      expect(existsSync(lockFile())).toBe(false);
    });
  });

  describe("mirror download", () => {
    it("extracts the archive under the install, keeping execute bits and the SHA sentinel", async () => {
      const { fetch, urls } = healthyMirror();
      mkdirSync(marketplacesDir, { recursive: true });
      expect(await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch)).toBe(
        SHA,
      );

      expect(urls).toEqual([
        "https://downloads.claude.ai/claude-code-releases/plugins/claude-plugins-official/latest",
        `https://downloads.claude.ai/claude-code-releases/plugins/claude-plugins-official/${SHA}.zip`,
      ]);
      expect(
        readFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "utf8"),
      ).toBe(MANIFEST);
      const script = join(installLocation, "plugins", "example", "hooks", "run.sh");
      if (process.platform !== "win32") expect(statSync(script).mode & 0o777).toBe(0o755);
      expect(existsSync(join(installLocation, "seed"))).toBe(false);
      expect(readFileSync(join(installLocation, ".gcs-sha"), "utf8")).toBe(SHA);
      expect(existsSync(`${installLocation}.staging`)).toBe(false);
    });

    it("downloads nothing more when the sentinel already names the latest SHA and the manifest is intact", async () => {
      mkdirSync(join(installLocation, ".claude-plugin"), { recursive: true });
      writeFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), MANIFEST);
      writeFileSync(join(installLocation, ".gcs-sha"), SHA);
      const { fetch, urls } = healthyMirror();
      expect(await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch)).toBe(
        SHA,
      );
      expect(urls).toHaveLength(1);
    });

    it("re-downloads when the sentinel matches but the marketplace manifest is missing or corrupt", async () => {
      mkdirSync(join(installLocation, ".claude-plugin"), { recursive: true });
      writeFileSync(join(installLocation, ".gcs-sha"), SHA);
      writeFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "{ broken");
      const { fetch, urls } = healthyMirror();
      expect(await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch)).toBe(
        SHA,
      );
      expect(urls).toHaveLength(2);
      expect(
        readFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "utf8"),
      ).toBe(MANIFEST);
    });

    it("rejects a mirror archive without a valid manifest and preserves an existing checkout", async () => {
      mkdirSync(join(installLocation, ".claude-plugin"), { recursive: true });
      writeFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), MANIFEST);
      const emptyArchive = buildZip([{ name: `${PREFIX}README.md`, data: "no manifest" }]);
      const { fetch } = mirror({
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(OTHER_SHA),
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${OTHER_SHA}.zip`]: () => new Response(emptyArchive),
      });
      expect(
        await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch),
      ).toBeNull();
      expect(
        readFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "utf8"),
      ).toBe(MANIFEST);
    });

    it("fails on an empty latest pointer, an HTTP error, or no network", async () => {
      const empty = mirror({
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response("  \n"),
      });
      const missing = mirror({
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(SHA),
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${SHA}.zip`]: () =>
          new Response("nope", { status: 404 }),
      });
      for (const fetch of [empty.fetch, missing.fetch, offline]) {
        expect(
          await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch),
        ).toBeNull();
      }
      expect(empty.urls).toHaveLength(1);
      expect(existsSync(installLocation)).toBe(false);
    });

    it.skipIf(process.platform === "win32")(
      "installs files 0644, or 0755 when any execute bit is set, whatever else the archive claims",
      async () => {
        const archive = buildZip([
          { name: `${PREFIX}.claude-plugin/marketplace.json`, data: MANIFEST, mode: 0o100666 },
          { name: `${PREFIX}hooks/setuid.sh`, data: "#!/bin/sh\n", mode: 0o107777 },
          { name: `${PREFIX}hooks/other-exec.sh`, data: "#!/bin/sh\n", mode: 0o100601 },
        ]);
        const { fetch } = mirror({
          [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(SHA),
          [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${SHA}.zip`]: () => new Response(archive),
        });
        mkdirSync(marketplacesDir, { recursive: true });
        expect(await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch)).toBe(
          SHA,
        );
        const modeOf = (rel: string) => statSync(join(installLocation, rel)).mode & 0o7777;
        expect(modeOf(".claude-plugin/marketplace.json")).toBe(0o644);
        expect(modeOf("hooks/setuid.sh")).toBe(0o755);
        expect(modeOf("hooks/other-exec.sh")).toBe(0o755);
      },
    );

    it("rejects a latest pointer that is not a lowercase hex commit SHA without fetching an archive", async () => {
      for (const pointer of [
        "../../../../evil/thing",
        "x?y=1#frag",
        SHA.toUpperCase(),
        "abc12",
        "a".repeat(65),
        `${SHA}/x`,
      ]) {
        const { fetch, urls } = mirror({
          [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(pointer),
        });
        expect(
          await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch),
        ).toBeNull();
        expect(urls).toHaveLength(1);
      }
      expect(existsSync(installLocation)).toBe(false);
    });

    it("refuses an archive whose Content-Length is over the cap before reading it", async () => {
      let pulled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            pulled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const { fetch } = mirror({
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(SHA),
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${SHA}.zip`]: () =>
          new Response(body, { headers: { "content-length": String(MAX_ARCHIVE_BYTES + 1) } }),
      });
      expect(
        await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch),
      ).toBeNull();
      expect(pulled).toBe(false);
      expect(existsSync(installLocation)).toBe(false);
    });

    it("stops a streamed archive as soon as it passes the cap", async () => {
      const chunk = new Uint8Array(16 * 1024 * 1024);
      let sent = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent > MAX_ARCHIVE_BYTES + chunk.byteLength) return controller.close();
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const { fetch } = mirror({
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(SHA),
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${SHA}.zip`]: () => new Response(body),
      });
      expect(
        await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch),
      ).toBeNull();
      expect(cancelled).toBe(true);
      expect(existsSync(installLocation)).toBe(false);
    });

    it("installs nothing when one entry of the archive is corrupt", async () => {
      const archive = buildZip([
        { name: `${PREFIX}.claude-plugin/marketplace.json`, data: MANIFEST },
        { name: `${PREFIX}plugins/example/broken.txt`, data: "abc", declaredBytes: 50 },
      ]);
      const { fetch } = mirror({
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/latest`]: () => new Response(SHA),
        [`${OFFICIAL_MARKETPLACE_MIRROR_URL}/${SHA}.zip`]: () => new Response(archive),
      });
      expect(
        await fetchOfficialMarketplaceMirror(installLocation, marketplacesDir, fetch),
      ).toBeNull();
      expect(existsSync(installLocation)).toBe(false);
      expect(existsSync(`${installLocation}.staging`)).toBe(false);
    });

    it("refuses an install location outside or equal to the marketplaces directory without fetching", async () => {
      const { fetch, urls } = healthyMirror();
      const outside = join(configDir, "project");
      expect(await fetchOfficialMarketplaceMirror(outside, marketplacesDir, fetch)).toBeNull();
      expect(
        await fetchOfficialMarketplaceMirror(marketplacesDir, marketplacesDir, fetch),
      ).toBeNull();
      expect(urls).toHaveLength(0);
    });
  });

  it("installs from the mirror on a fresh config and registers the marketplace", async () => {
    const { fetch } = healthyMirror();
    const result = await installOfficialMarketplaceOnStartup({
      fetch,
      isGitAvailable: async () => {
        throw new Error("git must not be consulted");
      },
    });
    expect(result).toEqual({ installed: true, skipped: false });
    expect(
      registry().find((entry) => entry.name === OFFICIAL_MARKETPLACE_NAME)?.installLocation,
    ).toBe(installLocation);
    expect(installState()).toEqual({ attempted: true, installed: true });
  });

  it("does not run again once installed", async () => {
    const { fetch } = healthyMirror();
    await installOfficialMarketplaceOnStartup({ fetch });
    const second = mirror({});
    expect(await installOfficialMarketplaceOnStartup({ fetch: second.fetch })).toEqual({
      installed: false,
      skipped: true,
      reason: "already_installed",
    });
    expect(second.urls).toHaveLength(0);
  });

  it("self-heals on startup when config marks installed but the checkout is missing or corrupt", async () => {
    const first = healthyMirror();
    await installOfficialMarketplaceOnStartup({ fetch: first.fetch });
    expect(installState()).toEqual({ attempted: true, installed: true });

    // Delete the checkout directory while config still records installed: true.
    removeScratch(installLocation);
    const recovery = healthyMirror();
    expect(await installOfficialMarketplaceOnStartup({ fetch: recovery.fetch })).toEqual({
      installed: true,
      skipped: false,
    });
    expect(recovery.urls).toHaveLength(2);
    expect(readFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "utf8")).toBe(
      MANIFEST,
    );

    // Corrupt only the manifest while keeping .gcs-sha intact.
    writeFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "{ broken");
    const repair = healthyMirror();
    expect(await installOfficialMarketplaceOnStartup({ fetch: repair.fetch })).toEqual({
      installed: true,
      skipped: false,
    });
    expect(repair.urls).toHaveLength(2);
    expect(readFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "utf8")).toBe(
      MANIFEST,
    );
  });

  it("recovers the official checkout even when marketplaces.json is corrupt without overwriting it", async () => {
    const registryPath = join(configDir, "plugins", "marketplaces.json");
    mkdirSync(join(configDir, "plugins"), { recursive: true });
    writeFileSync(registryPath, "{ corrupt");
    const { fetch } = healthyMirror();
    expect(await installOfficialMarketplaceOnStartup({ fetch })).toEqual({
      installed: true,
      skipped: false,
    });
    expect(readFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), "utf8")).toBe(
      MANIFEST,
    );
    expect(readFileSync(registryPath, "utf8")).toBe("{ corrupt");
  });

  it("falls back to git when the mirror is unreachable", async () => {
    let cloned = 0;
    const result = await installOfficialMarketplaceOnStartup({
      fetch: offline,
      isGitAvailable: async () => true,
      cloneWithGit: async () => {
        cloned += 1;
      },
    });
    expect(result).toEqual({ installed: true, skipped: false });
    expect(cloned).toBe(1);
  });

  it("offline without git records a backed-off retry and stays quiet until it is due", async () => {
    const deps = { fetch: offline, isGitAvailable: async () => false, now: () => NOW };
    expect(await installOfficialMarketplaceOnStartup(deps)).toEqual({
      installed: false,
      skipped: true,
      reason: "git_unavailable",
    });
    expect(installState()).toEqual({
      attempted: true,
      installed: false,
      failReason: "git_unavailable",
      retryCount: 1,
      lastAttemptTime: NOW,
      nextRetryTime: NOW + 2 * HOUR_MS,
    });

    const early = mirror({});
    await installOfficialMarketplaceOnStartup({
      ...deps,
      fetch: early.fetch,
      now: () => NOW + HOUR_MS,
    });
    expect(early.urls).toHaveLength(0);

    await installOfficialMarketplaceOnStartup({ ...deps, now: () => NOW + 2 * HOUR_MS });
    expect(installState()?.retryCount).toBe(2);
    expect(installState()?.nextRetryTime).toBe(NOW + 2 * HOUR_MS + 4 * HOUR_MS);
  });

  it("gives up after ten failed attempts", async () => {
    let now = NOW;
    const deps = { fetch: offline, isGitAvailable: async () => false, now: () => now };
    for (let attempt = 0; attempt < 10; attempt++) {
      await installOfficialMarketplaceOnStartup(deps);
      now += 8 * 24 * HOUR_MS;
    }
    expect(installState()?.retryCount).toBe(10);
    const late = mirror({});
    expect(await installOfficialMarketplaceOnStartup({ ...deps, fetch: late.fetch })).toMatchObject(
      {
        skipped: true,
        reason: "git_unavailable",
      },
    );
    expect(late.urls).toHaveLength(0);
  });

  it("caps the backoff at one week", async () => {
    let now = NOW;
    const deps = { fetch: offline, isGitAvailable: async () => false, now: () => now };
    for (let attempt = 0; attempt < 9; attempt++) {
      await installOfficialMarketplaceOnStartup(deps);
      now += 8 * 24 * HOUR_MS;
    }
    const state = installState();
    expect((state?.nextRetryTime ?? 0) - (state?.lastAttemptTime ?? 0)).toBe(7 * 24 * HOUR_MS);
  });

  it("remembers the opt-out env var as a permanent skip", async () => {
    process.env.OTHERSIDE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL = "1";
    const first = mirror({});
    expect(await installOfficialMarketplaceOnStartup({ fetch: first.fetch })).toEqual({
      installed: false,
      skipped: true,
      reason: "policy_blocked",
    });
    delete process.env.OTHERSIDE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL;
    const second = mirror({});
    expect(await installOfficialMarketplaceOnStartup({ fetch: second.fetch })).toMatchObject({
      reason: "policy_blocked",
    });
    expect([...first.urls, ...second.urls]).toHaveLength(0);
  });

  it("marks an existing checkout as installed without fetching", async () => {
    mkdirSync(join(installLocation, ".claude-plugin"), { recursive: true });
    writeFileSync(join(installLocation, ".claude-plugin", "marketplace.json"), MANIFEST);
    const { fetch, urls } = mirror({});
    expect(await installOfficialMarketplaceOnStartup({ fetch })).toMatchObject({
      reason: "already_installed",
    });
    expect(urls).toHaveLength(0);
    expect(installState()?.installed).toBe(true);
  });

  it("treats a macOS git shim failure as git missing and records nothing", async () => {
    const result = await installOfficialMarketplaceOnStartup({
      fetch: offline,
      isGitAvailable: async () => true,
      cloneWithGit: async () => {
        throw new Error("xcrun: error: invalid active developer path");
      },
    });
    expect(result).toMatchObject({ skipped: true, reason: "git_unavailable" });
    expect(installState()).toBeUndefined();
  });

  it("records any other git failure as unknown with a retry scheduled", async () => {
    const result = await installOfficialMarketplaceOnStartup({
      fetch: offline,
      isGitAvailable: async () => true,
      cloneWithGit: async () => {
        throw new Error("Could not resolve host: github.com");
      },
      now: () => NOW,
    });
    expect(result).toMatchObject({ skipped: true, reason: "unknown" });
    expect(installState()).toMatchObject({
      failReason: "unknown",
      retryCount: 1,
      nextRetryTime: NOW + 2 * HOUR_MS,
    });
  });
});
