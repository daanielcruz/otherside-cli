import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import type { PluginInstallScope } from "./identity.ts";
import {
  EDITABLE_PLUGIN_SCOPES,
  isRecord,
  readPluginSettings,
  updatePluginSettings,
} from "./settings.ts";

export type MarketplaceSourceType = "git" | "github" | "file" | "url";

export interface KnownMarketplace {
  name: string;
  source: string;
  sourceType: MarketplaceSourceType;
  installLocation: string;
  lastUpdated: string;
  builtIn?: boolean;
  scoped?: boolean;
  synthetic?: boolean;
  sparsePaths?: string[];
  ref?: string;
}

export const OFFICIAL_MARKETPLACE_NAME = "claude-plugins-official";
export const OFFICIAL_MARKETPLACE_SOURCE = "anthropics/claude-plugins-official";

function officialMarketplace(lastUpdated = "1970-01-01T00:00:00.000Z"): KnownMarketplace {
  return {
    name: OFFICIAL_MARKETPLACE_NAME,
    source: OFFICIAL_MARKETPLACE_SOURCE,
    sourceType: "github",
    installLocation: join(configRoot(), "plugins", "marketplaces", OFFICIAL_MARKETPLACE_NAME),
    lastUpdated,
    builtIn: true,
  };
}

function marketplacesPath(): string {
  return join(configRoot(), "plugins", "marketplaces.json");
}

function readAll(): KnownMarketplace[] {
  const path = marketplacesPath();
  if (!existsSync(path)) return [];
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    !Array.isArray(raw) ||
    raw.some(
      (entry) =>
        !isRecord(entry) ||
        typeof entry.name !== "string" ||
        typeof entry.source !== "string" ||
        !["git", "github", "file", "url"].includes(String(entry.sourceType)) ||
        typeof entry.installLocation !== "string",
    )
  ) {
    throw new Error(`Invalid marketplace registry: ${path}`);
  }
  return raw as KnownMarketplace[];
}

function readAllSafe(): KnownMarketplace[] {
  try {
    return readAll();
  } catch {
    return [];
  }
}

function updateAll(
  update: (entries: KnownMarketplace[]) => KnownMarketplace[],
): KnownMarketplace[] {
  const path = marketplacesPath();
  mkdirSync(dirname(path), { recursive: true });
  return withFileLockSync(path, () => {
    const entries = update(readAll());
    atomicWriteFileSync(path, `${JSON.stringify(entries, null, 2)}\n`);
    return entries;
  });
}

function declarations(scope: PluginInstallScope): Record<string, unknown> {
  const raw = readPluginSettings(scope).extraKnownMarketplaces;
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new Error(`Invalid extraKnownMarketplaces at ${scope} scope`);
  return raw;
}

function declaredMarketplace(
  name: string,
  declaration: unknown,
  cached?: KnownMarketplace,
): KnownMarketplace {
  const source = isRecord(declaration) ? declaration.source : undefined;
  if (!isRecord(source)) throw new Error(`Invalid marketplace declaration: ${name}`);
  const kind = source.source;
  const value =
    kind === "github"
      ? source.repo
      : kind === "directory" || kind === "file"
        ? source.path
        : source.url;
  if (
    typeof value !== "string" ||
    !["github", "git", "directory", "file", "url"].includes(String(kind))
  )
    throw new Error(`Invalid marketplace source: ${name}`);
  return {
    name,
    source: value,
    sourceType: kind === "directory" || kind === "file" ? "file" : (kind as MarketplaceSourceType),
    installLocation:
      kind === "directory"
        ? value
        : cached?.source === value
          ? cached.installLocation
          : join(configRoot(), "plugins", "marketplaces", name),
    lastUpdated: cached?.lastUpdated ?? "1970-01-01T00:00:00.000Z",
    scoped: true,
    ...(Array.isArray(source.sparsePaths)
      ? {
          sparsePaths: source.sparsePaths.filter(
            (item): item is string => typeof item === "string",
          ),
        }
      : {}),
    ...(typeof source.ref === "string" ? { ref: source.ref } : {}),
  };
}

export function listKnownMarketplaces(): KnownMarketplace[] {
  const cached = readAllSafe();
  const merged = new Map(
    cached.filter((entry) => !entry.scoped && !entry.synthetic).map((entry) => [entry.name, entry]),
  );
  for (const scope of EDITABLE_PLUGIN_SCOPES) {
    for (const [name, declaration] of Object.entries(declarations(scope))) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name))
        throw new Error(`Invalid marketplace name: ${name}`);
      merged.set(
        name,
        declaredMarketplace(
          name,
          declaration,
          cached.find((entry) => entry.name === name),
        ),
      );
    }
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function listAvailableMarketplaces(): KnownMarketplace[] {
  const configured = listKnownMarketplaces();
  const official = configured.find((entry) => entry.name === OFFICIAL_MARKETPLACE_NAME);
  return [
    officialMarketplace(official?.lastUpdated),
    ...configured.filter((entry) => entry.name !== OFFICIAL_MARKETPLACE_NAME),
  ];
}

export function getKnownMarketplace(name: string): KnownMarketplace | undefined {
  return (
    listAvailableMarketplaces().find((entry) => entry.name === name) ??
    readAllSafe().find((entry) => entry.name === name && entry.synthetic)
  );
}

export function marketplaceSource(entry: KnownMarketplace): Record<string, unknown> {
  return {
    source: entry.sourceType === "file" ? "directory" : entry.sourceType,
    ...(entry.sourceType === "github"
      ? { repo: entry.source }
      : entry.sourceType === "file"
        ? { path: entry.source }
        : { url: entry.source }),
    ...(entry.sparsePaths ? { sparsePaths: entry.sparsePaths } : {}),
    ...(entry.ref ? { ref: entry.ref } : {}),
  };
}

export function addKnownMarketplace(entry: KnownMarketplace, scope?: PluginInstallScope): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(entry.name))
    throw new Error(`Invalid marketplace name: ${entry.name}`);
  if (scope) {
    updatePluginSettings(scope, (settings) => {
      const current = settings.extraKnownMarketplaces;
      if (current !== undefined && !isRecord(current))
        throw new Error("Invalid extraKnownMarketplaces");
      settings.extraKnownMarketplaces = {
        ...(current ?? {}),
        [entry.name]: { source: marketplaceSource(entry) },
      };
    });
  }
  updateAll((entries) => [
    ...entries.filter((item) => item.name !== entry.name),
    { ...entry, ...(scope ? { scoped: true } : {}), lastUpdated: new Date().toISOString() },
  ]);
}

function isManagedCachePath(path: string): boolean {
  const root = resolve(configRoot(), "plugins", "marketplaces");
  const rel = relative(root, resolve(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function removeKnownMarketplace(name: string, requestedScope?: PluginInstallScope): boolean {
  // Validate every source before any mutation; corrupt settings must never be replaced.
  const scopes = requestedScope ? [requestedScope] : [...EDITABLE_PLUGIN_SCOPES];
  const declared = scopes.filter((scope) => Object.hasOwn(declarations(scope), name));
  const cached = readAll().find((entry) => entry.name === name);
  if (
    declared.length === 0 &&
    (!cached || cached.scoped || (requestedScope && requestedScope !== "user"))
  )
    return false;
  for (const scope of declared) {
    updatePluginSettings(scope, (settings) => {
      const next = { ...declarations(scope) };
      delete next[name];
      settings.extraKnownMarketplaces = next;
    });
  }
  // Scoped cache metadata is shared with other projects. Keep it: declarations,
  // not cache presence, decide visibility. Never delete a local source directory.
  if (cached && !cached.scoped) {
    updateAll((entries) => entries.filter((entry) => entry.name !== name));
    if (cached.sourceType !== "file" && isManagedCachePath(cached.installLocation))
      rmSync(cached.installLocation, { recursive: true, force: true });
  }
  return true;
}
