import { createHash } from "node:crypto";
import { loadConfigSync } from "@/kernel/config/config.ts";
import {
  projectSettingsPath,
  readProjectSettings,
  userSettingsPath,
} from "@/kernel/config/scope.ts";
import {
  loadProjectMcpServerStatuses,
  type ProjectMcpServerStatus,
  projectDefinitionYields,
  readMcpDefinitions,
  type WritableMcpScope,
} from "@/kernel/mcp/config.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import { isMcpServerPermittedByPolicy } from "@/kernel/mcp/server-policy.ts";
import { readDisabledFromScope } from "@/kernel/mcp/server-settings.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { pluginMcpServers } from "./plugins.ts";

export type McpServerScope = WritableMcpScope | "plugin";

/** Where a name is recorded as disabled; each file the union is read from. */
export type DisabledMcpRecord = { scope: "user" | "project" | "local"; path: string };

/** One server definition as the person manages it, with everything its row is decided from. */
export interface McpServerEntry {
  id: string;
  name: string;
  scope: McpServerScope;
  /** The file holding the definition; absent for a plugin's server. */
  path?: string;
  pluginName?: string;
  /** The entry as the file holds it; absent for a plugin's server. */
  raw?: unknown;
  /** The definition as stored, null when the entry does not validate. */
  config: McpServerConfig | null;
  problem?: string;
  /** The definition with its `${NAME}` references expanded, as a session starts it. */
  runtime: McpServerConfig | null;
  /** The scope whose definition of the same name is used instead of this one. */
  overriddenBy?: WritableMcpScope;
  /** The installed plugin of the same name whose servers are used instead of this plugin's. */
  heldBy?: { plugin: string; marketplace: string };
  permitted: boolean;
  projectStatus?: ProjectMcpServerStatus;
  disabledIn: DisabledMcpRecord[];
}

export interface McpServerInventory {
  directory?: string;
  entries: McpServerEntry[];
  unreadable: { scope: WritableMcpScope; path: string }[];
}

/**
 * The folder the user's own things are resolved from when no directory is given. No project is
 * kept or installed there, so only the user's files, plugins and policy apply.
 */
export function userOnlyDirectory(): string {
  return configRoot();
}

export function opaqueId(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);
}

function disabledRecords(directory: string | undefined): (name: string) => DisabledMcpRecord[] {
  const files: Array<DisabledMcpRecord & { names: string[] }> = [
    {
      scope: "user",
      path: userSettingsPath(),
      names: readDisabledFromScope(loadConfigSync().disabledMcpServers),
    },
  ];
  if (directory !== undefined) {
    for (const scope of ["project", "local"] as const)
      files.push({
        scope,
        path: projectSettingsPath(directory, scope),
        names: readDisabledFromScope(readProjectSettings(directory, scope).disabledMcpServers),
      });
  }
  return (name) =>
    files.filter((file) => file.names.includes(name)).map(({ scope, path }) => ({ scope, path }));
}

/** Everything the MCP list of `directory` shows, read from files only: nothing connects. */
export async function readMcpInventory(directory?: string): Promise<McpServerInventory> {
  const policyDirectory = directory ?? userOnlyDirectory();
  const scan = readMcpDefinitions(directory);
  const projectNames = scan.definitions
    .filter((definition) => definition.scope === "project" && definition.config)
    .map((definition) => definition.name);
  const statuses =
    directory === undefined
      ? new Map<string, ProjectMcpServerStatus>()
      : await loadProjectMcpServerStatuses(directory, projectNames);
  // The last valid definition of a name is the one sessions use, unless it is a project
  // server nobody approved and the name was already defined.
  const used = new Map<string, { index: number; scope: WritableMcpScope }>();
  scan.definitions.forEach((definition, index) => {
    if (!definition.config) return;
    const yields =
      definition.scope === "project" && projectDefinitionYields(statuses.get(definition.name));
    if (yields && used.has(definition.name)) return;
    used.set(definition.name, { index, scope: definition.scope });
  });
  const disabledIn = disabledRecords(directory);
  const entries: McpServerEntry[] = scan.definitions.map((definition, index) => {
    const { name, scope, path, raw, config } = definition;
    const runtime = config ? expandServerEnvironment(config) : null;
    const winner = used.get(name);
    const overriddenBy = config !== null && winner && winner.index !== index ? winner.scope : null;
    const status = scope === "project" && config ? statuses.get(name) : undefined;
    return {
      id: opaqueId(scope, path, name),
      name,
      scope,
      path,
      raw,
      config,
      ...(definition.problem ? { problem: definition.problem } : {}),
      runtime,
      ...(overriddenBy ? { overriddenBy } : {}),
      permitted: runtime === null || isMcpServerPermittedByPolicy(policyDirectory, name, runtime),
      ...(status ? { projectStatus: status } : {}),
      disabledIn: disabledIn(name),
    };
  });
  for (const { name, config, overriddenBy } of pluginMcpServers(policyDirectory)) {
    const runtime = expandServerEnvironment(config);
    entries.push({
      id: opaqueId("plugin", name),
      name,
      scope: "plugin",
      pluginName: name.split(":")[1]?.split("@")[0] ?? name,
      config,
      runtime,
      ...(overriddenBy
        ? { heldBy: { plugin: overriddenBy.plugin, marketplace: overriddenBy.marketplace } }
        : {}),
      permitted: isMcpServerPermittedByPolicy(policyDirectory, name, runtime),
      disabledIn: disabledIn(name),
    });
  }
  return {
    ...(directory !== undefined ? { directory } : {}),
    entries,
    unreadable: scan.unreadable,
  };
}
