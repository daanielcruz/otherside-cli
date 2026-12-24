import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginRegistryEntry } from "@/engine/plugins/registry.ts";
import * as plugins from "@/engine/plugins/registry.ts";
import type { McpServerConfig as RuntimeMcpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { expandPluginRoot, PLUGIN_ROOT_ENV } from "@/kernel/std/fs/plugin-root.ts";
import { substitutePluginConfiguration } from "./configuration.ts";
import type { PluginId } from "./identity.ts";
import { encodePluginPathSegment } from "./installations.ts";
import {
  type McpServerConfig as ManifestMcpServerConfig,
  McpServerConfigSchema,
} from "./manifest.ts";
import {
  type PartNameTable,
  type PluginNameOwner,
  pluginPartName,
  pluginServerName,
} from "./part-names.ts";

function resolveMaybePath(
  value: string,
  pluginDir: string,
  existsSyncFn: (path: string) => boolean,
): string {
  const expanded = expandPluginRoot(value, pluginDir);
  if (isAbsolute(expanded) || expanded.startsWith("-")) return expanded;
  const candidate = join(pluginDir, expanded);
  return existsSyncFn(candidate) ? candidate : expanded;
}

function pluginDataDir(pluginId: string): string {
  const dir = join(configRoot(), "plugins", "data", encodePluginPathSegment(pluginId));
  mkdirSync(dir, { recursive: true });
  return dir;
}

function pluginServerEnv(
  env: Record<string, string> | undefined,
  pluginDir: string,
  pluginSource: string,
): Record<string, string> {
  const out: Record<string, string> = {
    [PLUGIN_ROOT_ENV]: pluginDir,
    CLAUDE_PLUGIN_DATA: pluginDataDir(pluginSource),
  };
  if (env) {
    for (const [key, value] of Object.entries(env)) out[key] = expandPluginRoot(value, pluginDir);
  }
  return out;
}

function expandHeaders(
  headers: Record<string, string> | undefined,
  pluginDir: string,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) out[key] = expandPluginRoot(value, pluginDir);
  return out;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(canonicalPath(root), canonicalPath(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function parseServerRecord(raw: unknown): Record<string, ManifestMcpServerConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const root = raw as Record<string, unknown>;
  const candidate =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? (root.mcpServers as Record<string, unknown>)
      : root;
  const servers: Record<string, ManifestMcpServerConfig> = {};
  for (const [name, value] of Object.entries(candidate)) {
    const parsed = McpServerConfigSchema.safeParse(value);
    if (parsed.success) servers[name] = parsed.data;
  }
  return servers;
}

function loadServerRecord(
  pluginDir: string,
  relativePath: string,
): Record<string, ManifestMcpServerConfig> {
  const path = resolve(pluginDir, relativePath);
  if (!isWithinRoot(pluginDir, path)) return {};
  try {
    return parseServerRecord(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

function pluginServerRecords(
  pluginDir: string,
  spec: unknown,
): Record<string, ManifestMcpServerConfig> {
  const records: Record<string, ManifestMcpServerConfig> = loadServerRecord(pluginDir, ".mcp.json");
  const items = Array.isArray(spec) ? spec : spec === undefined ? [] : [spec];
  for (const item of items) {
    const next =
      typeof item === "string" ? loadServerRecord(pluginDir, item) : parseServerRecord(item);
    Object.assign(records, next);
  }
  return records;
}

function configuredValue(value: unknown, pluginId: string): unknown {
  if (typeof value === "string") return substitutePluginConfiguration(value, pluginId, true);
  if (Array.isArray(value)) return value.map((item) => configuredValue(item, pluginId));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, configuredValue(item, pluginId)]),
    );
  return value;
}

function adaptServer(
  input: ManifestMcpServerConfig,
  pluginDir: string,
  pluginId: string,
  existsSyncFn: (path: string) => boolean,
): RuntimeMcpServerConfig | null {
  const configured = McpServerConfigSchema.safeParse(configuredValue(input, pluginId));
  if (!configured.success) return null;
  const server = configured.data;
  if (
    (server.type === undefined || server.type === "stdio") &&
    typeof server.command === "string"
  ) {
    const expandedCwd = server.cwd ? expandPluginRoot(server.cwd, pluginDir) : undefined;
    const cwd = expandedCwd
      ? isAbsolute(expandedCwd)
        ? expandedCwd
        : resolve(pluginDir, expandedCwd)
      : undefined;
    return {
      type: "stdio",
      command: resolveMaybePath(server.command, pluginDir, existsSyncFn),
      args: (server.args ?? []).map((a) => resolveMaybePath(a, pluginDir, existsSyncFn)),
      env: pluginServerEnv(server.env, pluginDir, pluginId),
      ...(cwd ? { cwd } : {}),
    };
  }
  if (
    (server.type === undefined || server.type === "http" || server.type === "sse") &&
    typeof server.url === "string"
  ) {
    const headers = expandHeaders(server.headers, pluginDir);
    const oauthScopes = server.oauth?.scope ?? server.oauth?.scopes?.join(" ");
    return {
      type: server.type === "sse" ? "sse" : "http",
      url: expandPluginRoot(server.url, pluginDir),
      ...(headers ? { headers } : {}),
      ...(oauthScopes ? { oauthScopes } : {}),
      ...(server.oauth?.clientId || server.oauth?.callbackPort || server.oauth?.scopes
        ? {
            oauth: {
              ...(server.oauth.clientId ? { clientId: server.oauth.clientId } : {}),
              ...(server.oauth.callbackPort ? { callbackPort: server.oauth.callbackPort } : {}),
              ...(server.oauth.scope ? { scope: server.oauth.scope } : {}),
              ...(server.oauth.scopes ? { scopes: server.oauth.scopes.join(" ") } : {}),
            },
          }
        : {}),
    };
  }
  return null;
}

/** One MCP server a loaded plugin brings, under the name its plugin's naming gives it. */
export interface PluginMcpServer {
  /** The configured name: `plugin:<plugin>:<server>`, or the full form when overridden. */
  readonly name: string;
  readonly pluginId: PluginId;
  readonly server: string;
  readonly config: RuntimeMcpServerConfig;
  /** Another plugin holds the short name: this server is listed, never connected. */
  readonly overriddenBy?: PluginNameOwner;
}

export interface PluginMcpServerOptions {
  readonly existsSync?: (path: string) => boolean;
  readonly entries?: readonly PluginRegistryEntry[];
  readonly names?: PartNameTable;
}

/** Every server the enabled plugins bring, overridden ones included. */
export function listPluginMcpServers(options?: PluginMcpServerOptions): PluginMcpServer[] {
  const existsSyncFn = options?.existsSync ?? existsSync;
  const servers: PluginMcpServer[] = [];
  const entries = options?.entries ?? plugins.list();
  for (const { pluginId, plugin } of entries) {
    if (!options?.entries && !plugins.isRuntimeEnabled(pluginId)) continue;
    const records = pluginServerRecords(plugin.path, plugin.manifest.mcpServers);
    for (const [server, record] of Object.entries(records)) {
      const config = adaptServer(record, plugin.path, pluginId, existsSyncFn);
      if (!config) continue;
      const { overriddenBy } = pluginPartName(pluginId, server, options?.names);
      servers.push({
        name: pluginServerName(pluginId, server, options?.names),
        pluginId,
        server,
        config,
        ...(overriddenBy ? { overriddenBy } : {}),
      });
    }
  }
  return servers;
}

/** The servers that connect: every plugin server whose name its plugin owns. */
export function gatherPluginMcpServers(
  options?: PluginMcpServerOptions,
): Record<string, RuntimeMcpServerConfig> {
  const out: Record<string, RuntimeMcpServerConfig> = {};
  for (const server of listPluginMcpServers(options)) {
    if (!server.overriddenBy) out[server.name] = server.config;
  }
  return out;
}

export type OverriddenPluginMcpServer = PluginMcpServer & {
  readonly overriddenBy: PluginNameOwner;
};

/** The plugin servers that do not connect because another plugin holds their short name. */
export function listOverriddenPluginMcpServers(): OverriddenPluginMcpServer[] {
  return listPluginMcpServers().filter(
    (server): server is OverriddenPluginMcpServer => server.overriddenBy !== undefined,
  );
}
