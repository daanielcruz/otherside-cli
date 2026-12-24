import { resolve, sep } from "node:path";
import { type PluginId, parsePluginId } from "./identity.ts";
import type { PluginInstallation } from "./installation-records.ts";
import type { LoadedPlugin } from "./loader.ts";

/** The plugin that holds a plugin name's short part names. */
export interface PluginNameOwner {
  readonly pluginId: PluginId;
  readonly plugin: string;
  readonly marketplace: string;
}

/** How one loaded plugin's parts are named: by the short prefix when it owns its name. */
export interface PluginPartNaming {
  readonly pluginId: PluginId;
  readonly fullPrefix: string;
  readonly partPrefix?: string;
  readonly overriddenBy?: PluginNameOwner;
}

export interface PartName {
  /** The name the part is registered and offered under. */
  readonly name: string;
  /** `<plugin>@<marketplace>:<part>`: what a person types to reach exactly this part. */
  readonly fullName: string;
  readonly overriddenBy?: PluginNameOwner;
}

export interface PartNameSources {
  readonly entries: readonly { readonly pluginId: PluginId; readonly plugin: LoadedPlugin }[];
  readonly installations: readonly PluginInstallation[];
  /** Directories given for one run; a plugin loaded from one comes before every installed one. */
  readonly sessionPluginDirs: readonly string[];
}

export type PartNameTable = ReadonlyMap<PluginId, PluginPartNaming>;

export const PLUGIN_SERVER_PREFIX = "plugin:";

let current: PartNameTable = new Map();

function earliestInstalls(installations: readonly PluginInstallation[]): Map<PluginId, string> {
  const earliest = new Map<PluginId, string>();
  for (const { identity, installedAt } of installations) {
    const previous = earliest.get(identity);
    if (previous === undefined || installedAt < previous) earliest.set(identity, installedAt);
  }
  return earliest;
}

function isWithin(dir: string, path: string): boolean {
  return path.startsWith(`${dir}${sep}`);
}

/**
 * Plugins in the order they are loaded: one given for this run first, then installed
 * ones by when they were first installed, then the rest; ties by plugin id.
 */
export function pluginLoadOrder<T extends PartNameSources["entries"][number]>(
  entries: readonly T[],
  sources: Omit<PartNameSources, "entries">,
): T[] {
  const sessionDirs = sources.sessionPluginDirs.map((dir) => resolve(dir));
  const installedAt = earliestInstalls(sources.installations);
  const rank = ({ pluginId, plugin }: T): number => {
    const path = resolve(plugin.path);
    if (sessionDirs.some((dir) => isWithin(dir, path))) return 0;
    return installedAt.has(pluginId) ? 1 : 2;
  };
  return [...entries].sort((left, right) => {
    const byRank = rank(left) - rank(right);
    if (byRank !== 0) return byRank;
    const leftAt = installedAt.get(left.pluginId) ?? "";
    const rightAt = installedAt.get(right.pluginId) ?? "";
    if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
    return left.pluginId.localeCompare(right.pluginId);
  });
}

function nameOwner(pluginId: PluginId, plugin: LoadedPlugin): PluginNameOwner {
  return {
    pluginId,
    plugin: plugin.name,
    marketplace: parsePluginId(pluginId)?.marketplace ?? plugin.source,
  };
}

/** Who owns each plugin name among the given plugins: the first of that name to load. */
export function resolvePartNames(sources: PartNameSources): PartNameTable {
  const owners = new Map<string, PluginNameOwner>();
  const table = new Map<PluginId, PluginPartNaming>();
  for (const { pluginId, plugin } of pluginLoadOrder(sources.entries, sources)) {
    const fullPrefix = `${pluginId}:`;
    const owner = owners.get(plugin.name);
    if (owner) {
      table.set(pluginId, { pluginId, fullPrefix, overriddenBy: owner });
      continue;
    }
    owners.set(plugin.name, nameOwner(pluginId, plugin));
    table.set(pluginId, { pluginId, fullPrefix, partPrefix: `${plugin.name}:` });
  }
  return table;
}

export function replacePartNames(table: PartNameTable): void {
  current = table;
}

export function currentPartNames(): PartNameTable {
  return current;
}

/** What a plugin's part is called, and whether another plugin holds its short name. */
export function pluginPartName(
  pluginId: PluginId,
  part: string,
  table: PartNameTable = current,
): PartName {
  const naming = table.get(pluginId);
  const fullName = `${pluginId}:${part}`;
  if (naming?.partPrefix === undefined) {
    return {
      name: fullName,
      fullName,
      ...(naming?.overriddenBy ? { overriddenBy: naming.overriddenBy } : {}),
    };
  }
  return { name: `${naming.partPrefix}${part}`, fullName };
}

/** The plugin holding this plugin's name, when it is not this plugin itself. */
export function pluginOverriddenBy(
  pluginId: PluginId,
  table: PartNameTable = current,
): PluginNameOwner | undefined {
  return table.get(pluginId)?.overriddenBy;
}

/** The key a plugin's MCP server is configured and connected under. */
export function pluginServerName(
  pluginId: PluginId,
  server: string,
  table: PartNameTable = current,
): string {
  return `${PLUGIN_SERVER_PREFIX}${pluginPartName(pluginId, server, table).name}`;
}

/** The plugin a registered part name belongs to, read by its prefix. */
export function pluginIdForPartName(
  name: string,
  table: PartNameTable = current,
): PluginId | undefined {
  for (const naming of table.values()) {
    if (naming.partPrefix !== undefined && name.startsWith(naming.partPrefix)) {
      return naming.pluginId;
    }
    if (name.startsWith(naming.fullPrefix)) return naming.pluginId;
  }
  return undefined;
}

/** The plugin an MCP server key belongs to, or undefined for a server no plugin brings. */
export function pluginIdForServerName(
  serverName: string,
  table: PartNameTable = current,
): PluginId | undefined {
  if (!serverName.startsWith(PLUGIN_SERVER_PREFIX)) return undefined;
  return pluginIdForPartName(serverName.slice(PLUGIN_SERVER_PREFIX.length), table);
}

/**
 * The registered name a typed part name reaches: `<plugin>@<marketplace>:<part>` names that
 * plugin's part, owner or not; anything else is already a registered name.
 */
export function registeredPartName(typed: string, table: PartNameTable = current): string {
  const lowered = typed.toLowerCase();
  for (const naming of table.values()) {
    if (!lowered.startsWith(naming.fullPrefix.toLowerCase())) continue;
    return pluginPartName(naming.pluginId, typed.slice(naming.fullPrefix.length), table).name;
  }
  return typed;
}
