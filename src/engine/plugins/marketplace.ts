import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { cloneRepo } from "@/kernel/std/proc/git.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { PluginInstallScope } from "./identity.ts";
import { listPluginInstallations } from "./installations.ts";
import { loadPluginFromDirectory } from "./loader.ts";
import {
  cloneTargetFor,
  detectSourceType,
  type MarketplaceManifest,
  type MarketplacePluginEntry,
  parseMarketplaceManifest,
  resolveFileSource,
} from "./marketplace-manifest.ts";
import {
  addKnownMarketplace,
  getKnownMarketplace,
  type KnownMarketplace,
  listAvailableMarketplaces,
  OFFICIAL_MARKETPLACE_NAME,
  OFFICIAL_MARKETPLACE_SOURCE,
} from "./marketplaces-store.ts";
import { enrichWithCatalogStats, resetOfficialCatalogStateForTests } from "./official-catalog.ts";
import {
  fetchOfficialMarketplaceMirror,
  INSTALL_IN_PROGRESS,
  withOfficialInstallLock,
} from "./official-marketplace-mirror.ts";
import { isRecord } from "./settings.ts";

export { OFFICIAL_MARKETPLACE_NAME, OFFICIAL_MARKETPLACE_SOURCE };

export interface AddMarketplaceResult {
  ok: boolean;
  name?: string;
  count?: number;
  bumped?: number;
  error?: string;
}

const MANIFEST_PATHS = [".claude-plugin/marketplace.json", "marketplace.json"];
const OFFICIAL_MARKETPLACE_SPARSE_PATHS = [".claude-plugin", "plugins", "external_plugins"];
const ADD_CLONE_TIMEOUT_MS = 120_000;

export function marketplacesCacheDir(): string {
  const dir = join(configRoot(), "plugins", "marketplaces");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export function cacheDirFor(name: string): string {
  return join(marketplacesCacheDir(), name);
}

function isOfficialMarketplaceSource(source: string): boolean {
  const normalized = source.replace(/\.git$/, "").replace(/\/$/, "");
  return (
    normalized === OFFICIAL_MARKETPLACE_SOURCE ||
    normalized === `https://github.com/${OFFICIAL_MARKETPLACE_SOURCE}`
  );
}

function readManifestAt(dir: string): MarketplaceManifest | null {
  for (const rel of MANIFEST_PATHS) {
    const file = existsSync(dir) && statSync(dir).isFile() ? dir : join(dir, rel);
    if (!existsSync(file)) continue;
    try {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      const parsed = parseMarketplaceManifest(raw);
      return parsed &&
        isRecord(raw) &&
        Array.isArray(raw.plugins) &&
        parsed.plugins.length === raw.plugins.length
        ? parsed
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

function swapDirectoryIntoPlace(staged: string, finalDir: string): string | null {
  const backup = `${staged}.previous`;
  try {
    if (existsSync(finalDir)) renameSync(finalDir, backup);
    renameSync(staged, finalDir);
    rmSync(backup, { recursive: true, force: true });
    return null;
  } catch (error) {
    if (!existsSync(finalDir) && existsSync(backup)) renameSync(backup, finalDir);
    rmSync(staged, { recursive: true, force: true });
    return error instanceof Error ? error.message : String(error);
  }
}

export async function fetchMarketplace(known: KnownMarketplace): Promise<{
  manifest: MarketplaceManifest | null;
  error?: string;
}> {
  if (known.sourceType === "file") {
    const dir = known.installLocation || known.source;
    if (!existsSync(dir)) {
      return { manifest: null, error: `marketplace path not found: ${dir}` };
    }
    const manifest = readManifestAt(dir);
    if (!manifest) return { manifest: null, error: `no marketplace manifest in ${dir}` };
    return { manifest };
  }
  const target = cloneTargetFor(known.source);
  if (!target.url) {
    return { manifest: null, error: `cannot resolve git source: ${known.source}` };
  }
  const temp = mkdtempSync(join(marketplacesCacheDir(), ".marketplace-"));
  const res = await cloneRepo(target.url, temp, {
    timeoutMs: ADD_CLONE_TIMEOUT_MS,
    ...(known.name === OFFICIAL_MARKETPLACE_NAME
      ? { sparsePaths: OFFICIAL_MARKETPLACE_SPARSE_PATHS }
      : {}),
  });
  if (!res.ok) {
    rmSync(temp, { recursive: true, force: true });
    return { manifest: null, error: res.error ?? "git clone failed" };
  }
  const manifest = readManifestAt(temp);
  if (!manifest) {
    rmSync(temp, { recursive: true, force: true });
    return { manifest: null, error: `no marketplace manifest in ${known.source}` };
  }
  const dest = cacheDirFor(known.name);
  const swapError = swapDirectoryIntoPlace(temp, dest);
  if (swapError) return { manifest: null, error: swapError };
  return { manifest };
}

export async function addMarketplace(
  rawSource: string,
  onProgress?: (message: string) => void,
  options?: {
    scope?: PluginInstallScope;
    sparsePaths?: string[] | undefined;
    refresh?: KnownMarketplace;
  },
): Promise<AddMarketplaceResult> {
  const type = /^https?:\/\/.*\.json(?:[?#].*)?$/i.test(rawSource)
    ? "url"
    : detectSourceType(rawSource);
  if (options?.sparsePaths?.length && type !== "git" && type !== "github")
    return {
      ok: false,
      error: `--sparse is only supported for github and git marketplace sources (got: ${type === "file" ? "directory" : type})`,
    };
  if (type === "file") rawSource = resolve(getTrackedCwd(), rawSource);
  const sparsePaths = options?.sparsePaths ?? options?.refresh?.sparsePaths;
  let manifest: MarketplaceManifest | null = null;
  let installLocation = "";
  if (type === "file") {
    if (!existsSync(rawSource)) return { ok: false, error: `path not found: ${rawSource}` };
    manifest = readManifestAt(rawSource);
    if (manifest?.name === OFFICIAL_MARKETPLACE_NAME) {
      return { ok: false, error: "the official marketplace source is fixed" };
    }
    installLocation = rawSource;
  } else if (type === "url") {
    const response = await fetch(rawSource, { signal: AbortSignal.timeout(ADD_CLONE_TIMEOUT_MS) });
    if (!response.ok)
      return { ok: false, error: `HTTP ${response.status} fetching marketplace: ${rawSource}` };
    const raw: unknown = await response.json();
    manifest = parseMarketplaceManifest(raw);
    if (!manifest) return { ok: false, error: "invalid marketplace manifest" };
    if (manifest.name === OFFICIAL_MARKETPLACE_NAME)
      return { ok: false, error: "the official marketplace source is fixed" };
    installLocation = cacheDirFor(manifest.name);
    mkdirSync(join(installLocation, ".claude-plugin"), { recursive: true });
    atomicWriteFileSync(
      join(installLocation, ".claude-plugin", "marketplace.json"),
      `${JSON.stringify(raw, null, 2)}\n`,
    );
  } else {
    const target = cloneTargetFor(rawSource);
    if (!target.url) return { ok: false, error: `cannot resolve git source: ${rawSource}` };
    const temp = mkdtempSync(join(marketplacesCacheDir(), ".marketplace-"));
    // A source already on the roster is being refreshed, not fetched for the first
    // time; the progress line names which of the two the wait is for.
    const seconds = ADD_CLONE_TIMEOUT_MS / 1000;
    const onRoster = listAvailableMarketplaces().some((entry) => entry.source === rawSource);
    onProgress?.(
      onRoster
        ? `Refreshing marketplace cache (timeout: ${seconds}s)…`
        : `Cloning repository (timeout: ${seconds}s): ${target.url}`,
    );
    const res = await cloneRepo(target.url, temp, {
      timeoutMs: ADD_CLONE_TIMEOUT_MS,
      ...(sparsePaths ? { sparsePaths } : {}),
    });
    if (!res.ok) {
      rmSync(temp, { recursive: true, force: true });
      return { ok: false, error: res.error ?? "git clone failed" };
    }
    onProgress?.("Clone complete, validating marketplace…");
    manifest = readManifestAt(temp);
    if (!manifest) {
      rmSync(temp, { recursive: true, force: true });
      return { ok: false, error: `no marketplace manifest in ${rawSource}` };
    }
    if (manifest.name === OFFICIAL_MARKETPLACE_NAME && !isOfficialMarketplaceSource(rawSource)) {
      rmSync(temp, { recursive: true, force: true });
      return { ok: false, error: "the official marketplace source is fixed" };
    }
    const finalDir = cacheDirFor(manifest.name);
    const swapError = swapDirectoryIntoPlace(temp, finalDir);
    if (swapError) return { ok: false, error: swapError };
    installLocation = finalDir;
  }
  if (!manifest) return { ok: false, error: "invalid marketplace manifest" };
  addKnownMarketplace(
    {
      name: manifest.name,
      source: rawSource,
      sourceType: type,
      installLocation,
      lastUpdated: new Date().toISOString(),
      ...(sparsePaths ? { sparsePaths } : {}),
      ...(options?.refresh?.scoped ? { scoped: true } : {}),
    },
    options?.refresh ? undefined : (options?.scope ?? "user"),
  );
  const bumped = countAvailablePluginUpdates(manifest, installLocation);
  return { ok: true, name: manifest.name, count: manifest.plugins.length, bumped };
}

/**
 * Re-fetch a marketplace from the source it was added with. The official
 * marketplace tries its mirror archive first before falling back to a sparse
 * git clone; other marketplaces replace their checkout through the add path.
 */
export async function refreshMarketplace(
  known: KnownMarketplace,
  onProgress?: (message: string) => void,
): Promise<AddMarketplaceResult> {
  if (known.name === OFFICIAL_MARKETPLACE_NAME) {
    const outcome = await withOfficialInstallLock(marketplacesCacheDir(), async () => {
      onProgress?.("Refreshing official marketplace…");
      const installLocation = cacheDirFor(OFFICIAL_MARKETPLACE_NAME);
      const sha = await fetchOfficialMarketplaceMirror(installLocation, marketplacesCacheDir());
      if (sha !== null) {
        const manifest = readManifestAt(installLocation);
        if (manifest) {
          try {
            addKnownMarketplace({
              name: OFFICIAL_MARKETPLACE_NAME,
              source: OFFICIAL_MARKETPLACE_SOURCE,
              sourceType: "github",
              installLocation,
              lastUpdated: new Date().toISOString(),
              builtIn: true,
            });
          } catch {}
          const bumped = countAvailablePluginUpdates(manifest, installLocation);
          return { ok: true, name: manifest.name, count: manifest.plugins.length, bumped };
        }
      }
      return addMarketplace(known.source, onProgress, {
        refresh: known,
        sparsePaths: known.sparsePaths ?? OFFICIAL_MARKETPLACE_SPARSE_PATHS,
      });
    });
    return outcome === INSTALL_IN_PROGRESS
      ? { ok: false, error: "Official marketplace refresh is already in progress" }
      : outcome;
  }
  return addMarketplace(known.source, onProgress, { refresh: known });
}

export function getCachedManifest(name: string): MarketplaceManifest | null {
  const known = getKnownMarketplace(name);
  if (!known) return null;
  const dir = known.sourceType === "file" ? known.installLocation : cacheDirFor(name);
  if (!existsSync(dir)) return null;
  return readManifestAt(dir);
}

/**
 * List plugins from a marketplace checkout manifest.
 *
 * The official checkout is put on disk at interactive startup. Install counts and last-updated
 * stamps are a separate overlay from the plugin-stats catalog and never
 * supply Discover entries. The catalog's `marketplace_entry` remains opaque.
 */
export function listMarketplacePlugins(name: string): MarketplacePluginEntry[] {
  const cached = getCachedManifest(name)?.plugins ?? [];
  return cached.length > 0 ? enrichWithCatalogStats(name, cached) : [];
}

/** Whether a real official marketplace checkout (manifest) is on disk. */
export function hasOfficialMarketplaceCheckout(): boolean {
  return readManifestAt(cacheDirFor(OFFICIAL_MARKETPLACE_NAME)) !== null;
}

/** Test helper: drop catalog memory + force next load from disk. */
export function _resetOfficialCatalogForTesting(): void {
  resetOfficialCatalogStateForTests();
}

function countAvailablePluginUpdates(
  manifest: MarketplaceManifest,
  marketplaceDir: string,
): number {
  let bumped = 0;
  const installed = listPluginInstallations().filter(
    (installation) => installation.marketplace === manifest.name,
  );
  for (const installation of installed) {
    const entry = manifest.plugins.find((plugin) => plugin.name === installation.pluginName);
    if (!entry) continue;
    const rawPath =
      typeof entry.source === "string"
        ? entry.source
        : entry.source.source === "file"
          ? entry.source.path
          : undefined;
    if (!rawPath) continue;
    const sourceDir = resolveFileSource(rawPath, marketplaceDir, manifest);
    if (!sourceDir || !existsSync(sourceDir)) continue;
    const available = loadPluginFromDirectory(sourceDir, manifest.name, { requireManifest: true });
    if (available?.manifest.version && available.manifest.version !== installation.version)
      bumped += 1;
  }
  return bumped;
}
