import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { MarketplaceSourceType } from "./marketplaces-store.ts";

export type PluginSource =
  | string
  | { source: "github"; repo: string; ref?: string; subdir?: string }
  | { source: "git" | "url"; url: string; ref?: string; subdir?: string }
  | { source: "git-subdir"; url: string; path: string; ref?: string }
  | { source: "file"; path: string }
  | { source: "npm"; package: string; version?: string; registry?: string }
  | { source: "unsupported"; error: string }
  | { source: "command"; command: string; timeout?: number; mode?: "copy" | "link" };

export interface MarketplacePluginEntry {
  name: string;
  version?: string;
  description?: string;
  category?: string;
  tags?: string[];
  installCount?: number;
  homepage?: string;
  /** Who publishes the entry, as the catalogue names them. */
  author?: string;
  lastUpdated?: string;
  communityManaged?: boolean;
  source: PluginSource;
  strict?: boolean;
}

export interface MarketplaceManifest {
  name: string;
  owner?: { name?: string; email?: string; url?: string };
  plugins: MarketplacePluginEntry[];
  metadata?: { pluginRoot?: string; version?: string; description?: string };
}

export const GITHUB_REPO_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function isSafeName(value: string): boolean {
  return SAFE_NAME_RE.test(value) && value !== "." && value !== "..";
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === "string" ? record[key] : undefined;
}

function parsePluginSource(raw: unknown): PluginSource | null {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const kind = source.source;
  if (kind === "npm" && typeof source.package === "string" && source.package.trim()) {
    if (
      source.registry !== undefined &&
      (typeof source.registry !== "string" || !/^https?:\/\//.test(source.registry))
    )
      return null;
    return {
      source: "npm",
      package: source.package,
      ...(typeof source.version === "string" ? { version: source.version } : {}),
      ...(typeof source.registry === "string" ? { registry: source.registry } : {}),
    };
  }
  if (kind === "archive")
    return {
      source: "unsupported",
      error:
        "Archive plugin sources are not supported by Otherside yet. Use a git, npm or command-copy source.",
    };
  if (kind === "unsupported")
    return {
      source: "unsupported",
      error: typeof source.error === "string" ? source.error : "Unsupported plugin source",
    };
  const ref = stringField(source, "ref");
  if (
    kind === "command" &&
    typeof source.command === "string" &&
    source.command.length > 0 &&
    source.command.length <= 4096 &&
    !/[^\x20-\x7e]| {4}/.test(source.command)
  ) {
    if (
      source.timeout !== undefined &&
      (typeof source.timeout !== "number" ||
        !Number.isInteger(source.timeout) ||
        source.timeout < 1 ||
        source.timeout > 600)
    )
      return null;
    if (source.mode !== undefined && source.mode !== "copy" && source.mode !== "link") return null;
    return {
      source: "command",
      command: source.command,
      ...(typeof source.timeout === "number" ? { timeout: source.timeout } : {}),
      ...(source.mode ? { mode: source.mode } : {}),
    };
  }
  if (kind === "github" && typeof source.repo === "string") {
    return {
      source: "github",
      repo: source.repo,
      ...(ref ? { ref } : {}),
      ...(typeof source.subdir === "string" ? { subdir: source.subdir } : {}),
    };
  }
  if ((kind === "git" || kind === "url") && typeof source.url === "string") {
    return {
      source: kind,
      url: source.url,
      ...(ref ? { ref } : {}),
      ...(typeof source.subdir === "string" ? { subdir: source.subdir } : {}),
    };
  }
  if (kind === "git-subdir" && typeof source.url === "string" && typeof source.path === "string") {
    return {
      source: "git-subdir",
      url: source.url,
      path: source.path,
      ...(ref ? { ref } : {}),
    };
  }
  if (kind === "file" && typeof source.path === "string") {
    return { source: "file", path: source.path };
  }
  return null;
}

/** An entry's author, written either as a name or as `{ name }`. */
function authorName(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value !== "object" || value === null) return undefined;
  const name = (value as Record<string, unknown>).name;
  return typeof name === "string" ? name.trim() || undefined : undefined;
}

export function parseMarketplaceManifest(raw: unknown): MarketplaceManifest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== "string" || !isSafeName(obj.name)) return null;
  if (!Array.isArray(obj.plugins)) return null;
  const plugins: MarketplacePluginEntry[] = [];
  for (const entry of obj.plugins) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.name !== "string" || !isSafeName(e.name)) continue;
    const source = parsePluginSource(e.source);
    if (!source) continue;
    const item: MarketplacePluginEntry = {
      name: e.name,
      source,
    };
    if (typeof e.version === "string" && e.version.trim()) item.version = e.version;
    if (typeof e.description === "string") item.description = e.description;
    if (typeof e.category === "string") item.category = e.category;
    if (typeof e.installCount === "number") item.installCount = e.installCount;
    if (typeof e.homepage === "string") item.homepage = e.homepage;
    const author = authorName(e.author);
    if (author) item.author = author;
    if (typeof e.communityManaged === "boolean") item.communityManaged = e.communityManaged;
    if (Array.isArray(e.tags)) {
      item.tags = e.tags.filter((t): t is string => typeof t === "string");
    }
    if (typeof e.strict === "boolean") item.strict = e.strict;
    plugins.push(item);
  }
  const result: MarketplaceManifest = { name: obj.name, plugins };
  if (typeof obj.owner === "object" && obj.owner !== null && !Array.isArray(obj.owner)) {
    const rawOwner = obj.owner as Record<string, unknown>;
    const owner = {
      ...(typeof rawOwner.name === "string" ? { name: rawOwner.name } : {}),
      ...(typeof rawOwner.email === "string" ? { email: rawOwner.email } : {}),
      ...(typeof rawOwner.url === "string" ? { url: rawOwner.url } : {}),
    };
    if (Object.keys(owner).length > 0) result.owner = owner;
  }
  if (typeof obj.metadata === "object" && obj.metadata !== null && !Array.isArray(obj.metadata)) {
    const rawMetadata = obj.metadata as Record<string, unknown>;
    const metadata = {
      ...(typeof rawMetadata.pluginRoot === "string" ? { pluginRoot: rawMetadata.pluginRoot } : {}),
      ...(typeof rawMetadata.version === "string" ? { version: rawMetadata.version } : {}),
      ...(typeof rawMetadata.description === "string"
        ? { description: rawMetadata.description }
        : {}),
    };
    if (Object.keys(metadata).length > 0) result.metadata = metadata;
  }
  return result;
}

export function detectSourceType(source: string): MarketplaceSourceType {
  if (/^https?:\/\//i.test(source) || /^git@/i.test(source) || /\.git$/i.test(source)) {
    return "git";
  }
  if (GITHUB_REPO_RE.test(source)) {
    return "github";
  }
  return "file";
}

export function githubUrl(repo: string): string {
  return repo.startsWith("https://") ? repo : `https://github.com/${repo}.git`;
}

export function cloneTargetFor(source: string): { url?: string } {
  const type = detectSourceType(source);
  if (type === "github") return { url: githubUrl(source) };
  if (type === "git") return { url: source };
  return {};
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(canonicalPath(root), canonicalPath(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve a manifest-relative file source, refusing paths that escape the marketplace. */
export function resolveFileSource(
  path: string,
  marketplaceDir: string,
  manifest: MarketplaceManifest,
): string | null {
  if (isAbsolute(path)) return null;
  const pluginRoot = manifest.metadata?.pluginRoot;
  if (pluginRoot && isAbsolute(pluginRoot)) return null;
  const base = pluginRoot ? resolve(marketplaceDir, pluginRoot) : resolve(marketplaceDir);
  if (!isWithinRoot(marketplaceDir, base)) return null;
  const target = resolve(base, path);
  return isWithinRoot(base, target) ? target : null;
}
