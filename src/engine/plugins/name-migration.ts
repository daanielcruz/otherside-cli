import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configPath, updateConfig } from "@/kernel/config/config.ts";
import { projectSettingsPath, writeProjectSettings } from "@/kernel/config/scope.ts";
import {
  clearOAuthRecord,
  loadOAuthRecord,
  type OAuthRecord,
  patchOAuthRecord,
} from "@/kernel/mcp/oauth/token-store.ts";
import { MCP_TOOL_PREFIX, sanitizeNamePart } from "@/kernel/mcp/protocol/wire-name.ts";
import { parseRuleValueText, serializeRuleValue } from "@/kernel/permissions/types.ts";
import { configRoot, isEphemeralCwd } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { PluginId } from "./identity.ts";
import type { PluginInstallation } from "./installation-records.ts";
import type { PluginLoadError } from "./loader.ts";
import { listPluginMcpServers } from "./mcp.ts";
import {
  type PartNameTable,
  PLUGIN_SERVER_PREFIX,
  pluginPartName,
  pluginServerName,
  resolvePartNames,
} from "./part-names.ts";
import type { PluginRegistryEntry } from "./registry.ts";

const REWRITE_RECORD = "plugin-part-names.json";
const PRIVATE_FILE_MODE = 0o600;
const NAMED_RULE_TOOLS = new Set(["Skill", "Workflow"]);

const rewrittenThisRun = new Set<string>();

export interface SavedNameSources {
  readonly cwd: string;
  readonly entries: readonly PluginRegistryEntry[];
  readonly enabled: ReadonlySet<PluginId>;
  readonly installations: readonly PluginInstallation[];
  readonly sessionPluginDirs: readonly string[];
}

interface Rename {
  readonly from: string;
  readonly to: string;
}

/** One plugin's names in the form saved before short names, and what each becomes. */
interface PluginRenames {
  readonly pluginId: PluginId;
  readonly parts: Rename;
  readonly servers: readonly (Rename & { readonly url?: string })[];
  readonly tools: readonly Rename[];
  /** The plugin holding the short name, when it is another plugin: nothing is renamed. */
  readonly heldBy?: PluginId;
}

interface KeptName {
  readonly pluginId: PluginId;
  readonly heldBy: PluginId;
  readonly text: string;
}

function savedServerName(pluginId: PluginId, server: string, names: PartNameTable): string {
  return `${PLUGIN_SERVER_PREFIX}${pluginPartName(pluginId, server, names).fullName}`;
}

function toolRename(server: Rename): Rename {
  return {
    from: `${MCP_TOOL_PREFIX}${sanitizeNamePart(server.from)}`,
    to: `${MCP_TOOL_PREFIX}${sanitizeNamePart(server.to)}`,
  };
}

/**
 * Which plugin each name belongs to for the rewrite: an enabled plugin that owns it, else
 * the first disabled plugin of that name to load, which owns it once enabled again.
 */
function rewriteNames(sources: SavedNameSources): PartNameTable {
  const enabled = sources.entries.filter(({ pluginId }) => sources.enabled.has(pluginId));
  const enabledNames = new Set(enabled.map(({ plugin }) => plugin.name));
  const unclaimed = sources.entries.filter(
    ({ pluginId, plugin }) => !sources.enabled.has(pluginId) && !enabledNames.has(plugin.name),
  );
  return resolvePartNames({ ...sources, entries: [...enabled, ...unclaimed] });
}

function pluginRenames(sources: SavedNameSources): PluginRenames[] {
  const names = rewriteNames(sources);
  return sources.entries.map(({ pluginId, plugin }) => {
    const naming = names.get(pluginId);
    const servers = listPluginMcpServers({ entries: [{ pluginId, plugin }], names }).map(
      ({ server, config }) => ({
        from: savedServerName(pluginId, server, names),
        to: pluginServerName(pluginId, server, names),
        ...("url" in config ? { url: config.url } : {}),
      }),
    );
    return {
      pluginId,
      parts: { from: `${pluginId}:`, to: naming?.partPrefix ?? `${pluginId}:` },
      servers,
      tools: servers.map(toolRename),
      ...(naming?.overriddenBy ? { heldBy: naming.overriddenBy.pluginId } : {}),
    };
  });
}

function renamedTool(toolName: string, tools: readonly Rename[]): string | undefined {
  for (const { from, to } of tools) {
    if (toolName === from) return to;
    if (toolName.startsWith(`${from}__`)) return `${to}${toolName.slice(from.length)}`;
  }
  return undefined;
}

function renamedPart(name: string, parts: Rename): string | undefined {
  const slash = name.startsWith("/") ? "/" : "";
  const bare = name.slice(slash.length);
  if (!bare.startsWith(parts.from)) return undefined;
  return `${slash}${parts.to}${bare.slice(parts.from.length)}`;
}

class SavedNameRewriter {
  readonly kept: KeptName[] = [];
  changed = false;

  constructor(private readonly renames: readonly PluginRenames[]) {}

  private rename(text: string, renamed: (plugin: PluginRenames) => string | undefined): string {
    for (const plugin of this.renames) {
      const next = renamed(plugin);
      if (next === undefined) continue;
      if (plugin.heldBy !== undefined) {
        this.kept.push({ pluginId: plugin.pluginId, heldBy: plugin.heldBy, text });
        return text;
      }
      if (next !== text) this.changed = true;
      return next;
    }
    return text;
  }

  rule(text: string): string {
    const value = parseRuleValueText(text);
    if (!value) return text;
    const named = value.ruleContent !== undefined && NAMED_RULE_TOOLS.has(value.toolName);
    return this.rename(text, (plugin) => {
      const toolName = renamedTool(value.toolName, plugin.tools);
      const ruleContent = named ? renamedPart(value.ruleContent!, plugin.parts) : undefined;
      if (toolName === undefined && ruleContent === undefined) return undefined;
      return serializeRuleValue({
        toolName: toolName ?? value.toolName,
        ...(value.ruleContent !== undefined
          ? { ruleContent: ruleContent ?? value.ruleContent }
          : {}),
      });
    });
  }

  serverName(name: string): string {
    return this.rename(name, (plugin) => plugin.servers.find(({ from }) => from === name)?.to);
  }

  partName(name: string): string {
    return this.rename(name, (plugin) => renamedPart(name, plugin.parts));
  }

  permissions(block: unknown): unknown {
    if (!isRecord(block)) return block;
    const next = { ...block };
    for (const behavior of ["allow", "ask", "deny"] as const) {
      const rules = block[behavior];
      if (!Array.isArray(rules)) continue;
      next[behavior] = rules.map((rule) => (typeof rule === "string" ? this.rule(rule) : rule));
    }
    return next;
  }

  serverNames(names: unknown): unknown {
    if (!Array.isArray(names)) return names;
    return names.map((name) => (typeof name === "string" ? this.serverName(name) : name));
  }

  keyedByPart<T>(map: Record<string, T> | undefined): Record<string, T> | undefined {
    if (!isRecord(map)) return map;
    const next: Record<string, T> = {};
    for (const [key, value] of Object.entries(map)) {
      const renamed = this.partName(key);
      if (renamed === key || !Object.hasOwn(map, renamed)) next[renamed] = value as T;
      else next[key] = value as T;
    }
    return next;
  }
}

interface SavedNames {
  permissions?: unknown;
  disabledMcpServers?: unknown;
  skillStates?: unknown;
  skillUsageStats?: unknown;
}

function rewriteFolderNames(file: SavedNames, rewriter: SavedNameRewriter): void {
  if (file.permissions !== undefined) file.permissions = rewriter.permissions(file.permissions);
  if (file.disabledMcpServers !== undefined) {
    file.disabledMcpServers = rewriter.serverNames(file.disabledMcpServers);
  }
}

function rewriteUserNames(file: SavedNames, rewriter: SavedNameRewriter): void {
  rewriteFolderNames(file, rewriter);
  if (isRecord(file.skillStates)) file.skillStates = rewriter.keyedByPart(file.skillStates);
  if (isRecord(file.skillUsageStats)) {
    file.skillUsageStats = rewriter.keyedByPart(file.skillUsageStats);
  }
}

type FileRewrite = (file: SavedNames, rewriter: SavedNameRewriter) => void;

/** A settings file, which of its names are rewritten, and the writer that keeps its other keys. */
interface SettingsTarget {
  readonly path: string;
  readonly apply: FileRewrite;
  readonly write: (mutate: (file: SavedNames) => void) => void;
}

/** The file's settings as JSON, `{}` when it does not exist, or null when it cannot be read. */
function readSettings(path: string): SavedNames | null {
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function recordPath(): string {
  return join(configRoot(), REWRITE_RECORD);
}

function readRecord(): Set<string> {
  const record = readSettings(recordPath()) as { files?: unknown } | null;
  const files = Array.isArray(record?.files) ? record.files : [];
  return new Set(files.filter((file): file is string => typeof file === "string"));
}

function writeRecord(files: ReadonlySet<string>): void {
  atomicWriteFileSync(
    recordPath(),
    `${JSON.stringify({ files: [...files] }, null, 2)}\n`,
    PRIVATE_FILE_MODE,
  );
}

function forgetRewrite(file: string): void {
  const record = readRecord();
  record.delete(file);
  writeRecord(record);
  rewrittenThisRun.delete(file);
}

function keptNotice(file: string, kept: KeptName): PluginLoadError {
  return {
    pluginId: kept.pluginId,
    path: file,
    stage: "registration",
    code: "PLUGIN_NAME_KEPT",
    message: `"${kept.text}" was kept as written: the short name is ${kept.heldBy}'s, so it still applies to ${kept.pluginId} only.`,
    recoveryHint: `Edit ${file} to give the same permission to ${kept.heldBy} by its short name.`,
  };
}

/**
 * Rewrites one settings file's saved plugin names. False when the file could not be read
 * or written, so it is tried again on a later load.
 */
function rewriteFile(
  target: SettingsTarget,
  renames: readonly PluginRenames[],
  report: (notice: PluginLoadError) => void,
): boolean {
  const saved = readSettings(target.path);
  if (saved === null) return false;
  const plan = new SavedNameRewriter(renames);
  target.apply(structuredClone(saved), plan);
  for (const kept of plan.kept) report(keptNotice(target.path, kept));
  if (!plan.changed) return true;
  try {
    target.write((file) => target.apply(file, new SavedNameRewriter(renames)));
    return true;
  } catch {
    return false;
  }
}

function userSettings(): SettingsTarget {
  const path = configPath();
  return {
    path,
    apply: rewriteUserNames,
    write: (mutate) => {
      void updateConfig((cfg) => mutate(cfg as SavedNames)).catch(() => forgetRewrite(path));
    },
  };
}

function folderSettings(cwd: string, kind: "project" | "local"): SettingsTarget {
  return {
    path: projectSettingsPath(cwd, kind),
    apply: rewriteFolderNames,
    write: (mutate) => writeProjectSettings(cwd, kind, (file) => mutate(file as SavedNames)),
  };
}

function hasRecord(record: OAuthRecord): boolean {
  return Object.keys(record).length > 0;
}

/** Moves each stored sign-in from a server's saved name to its new one; the address stays. */
function moveSignIns(renames: readonly PluginRenames[], report: (error: unknown) => void): void {
  for (const plugin of renames) {
    if (plugin.heldBy !== undefined) continue;
    for (const server of plugin.servers) {
      if (server.url === undefined || server.from === server.to) continue;
      const saved = loadOAuthRecord(server.from, server.url);
      if (!hasRecord(saved)) continue;
      patchOAuthRecord(server.to, saved, server.url).catch(report);
      if (!hasRecord(loadOAuthRecord(server.to, server.url))) continue;
      clearOAuthRecord(server.from, server.url).catch(report);
    }
  }
}

/**
 * Saved names that carry a plugin's marketplace are rewritten to the short form, once per
 * file: the user's settings, then each folder's project and local settings the first time
 * a corpus loads there. A name whose short form another plugin holds is kept and reported.
 */
export function rewriteSavedPluginNames(
  sources: SavedNameSources,
  report: (notice: PluginLoadError) => void,
): void {
  if (sources.entries.length === 0) return;
  const targets = [userSettings()];
  if (!isEphemeralCwd(sources.cwd)) {
    targets.push(folderSettings(sources.cwd, "project"), folderSettings(sources.cwd, "local"));
  }
  const pending = targets.filter(({ path }) => !rewrittenThisRun.has(path));
  if (pending.length === 0) return;
  const record = readRecord();
  const todo = pending.filter(({ path }) => !record.has(path));
  for (const { path } of pending) rewrittenThisRun.add(path);
  if (todo.length === 0) return;
  const renames = pluginRenames(sources);
  for (const target of todo) {
    if (rewriteFile(target, renames, report)) record.add(target.path);
    else rewrittenThisRun.delete(target.path);
  }
  moveSignIns(renames, (error) =>
    report({
      path: join(configRoot(), "credentials.json"),
      stage: "registration",
      code: "PLUGIN_SIGN_IN_MOVE_FAILED",
      message: error instanceof Error ? error.message : String(error),
      recoveryHint: "Sign in to the plugin's server again from /mcp.",
    }),
  );
  writeRecord(record);
}
