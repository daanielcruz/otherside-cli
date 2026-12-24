import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import {
  changeEnabledWithDependencies,
  registryDependencyPlugins,
  reverseDependents,
} from "./dependencies.ts";
import { type DependencyPrunePlan, orphanedAutoDependencies } from "./dependency-prune.ts";
import { canonicalProjectPath, type PluginInstallScope, parsePluginId } from "./identity.ts";
import { removePlugin } from "./install.ts";
import {
  formatPluginLookupFailure,
  listPluginInstallations,
  lookupPluginInstallation,
} from "./installations.ts";
import { loadPluginFromDirectory, loadPluginsFromDirectories } from "./loader.ts";
import { getCachedManifest } from "./marketplace.ts";
import { installMarketplacePlugin, updateMarketplacePlugin } from "./marketplace-install.ts";
import { listKnownMarketplaces } from "./marketplaces-store.ts";
import { installNpmPlugin, updateNpmPlugin } from "./npm-install.ts";
import { replacePartNames, resolvePartNames } from "./part-names.ts";
import {
  applyPersistedEnabledState,
  clear,
  isRuntimeEnabled,
  list,
  register,
  setEnabled,
} from "./registry.ts";
import {
  assertPluginEnabledWrite,
  EDITABLE_PLUGIN_SCOPES,
  enabledPluginsAtScope,
  readEnabledPlugins,
  writeEnabledPlugin,
} from "./settings.ts";

export interface PluginOperationResult {
  success: boolean;
  message: string;
  pluginId?: string;
  scope?: PluginInstallScope | undefined;
  failureCode?: string;
  alreadyInGoalState?: boolean;
  installedScope?: PluginInstallScope;
  reverseDependents?: string[];
  keptData?: boolean;
  configApplied?: boolean;
  updateOutcome?: "updated" | "up_to_date" | "skipped";
  oldVersion?: string;
  newVersion?: string | undefined;
  shownCommand?: import("./command-source.ts").ShownPluginCommand;
}

/** Disk-only bootstrap for terminal integrations; never fetches marketplace catalogs. */
export function loadInstalledPluginState(): void {
  const loaded = loadPluginsFromDirectories([]);
  const enabled = readEnabledPlugins();
  clear();
  for (const plugin of loaded.plugins) register(plugin);
  applyPersistedEnabledState(enabled);
  replacePartNames(
    resolvePartNames({
      entries: list().filter(({ pluginId }) => isRuntimeEnabled(pluginId)),
      installations: listPluginInstallations(),
      sessionPluginDirs: [],
    }),
  );
}

interface InstalledPluginRow {
  id: string;
  version: string;
  scope: PluginInstallScope;
  enabled: boolean;
  installPath: string;
  installedAt?: string;
  lastUpdated?: string;
  projectPath?: string;
  errors?: string[];
}

export function installedPluginRows(): InstalledPluginRow[] {
  const settings = readEnabledPlugins();
  const current = canonicalProjectPath(getTrackedCwd());
  const rows: InstalledPluginRow[] = listPluginInstallations()
    .filter((installation) => installation.scope === "user" || installation.projectPath === current)
    .sort((a, b) => a.identity.localeCompare(b.identity) || a.scope.localeCompare(b.scope))
    .map((installation) => {
      const loaded = loadPluginFromDirectory(installation.installPath, installation.identity, {
        requireManifest: true,
      });
      return {
        id: installation.identity,
        version: installation.version || "unknown",
        scope: installation.scope,
        enabled: settings[installation.identity] !== false,
        installPath: installation.installPath,
        installedAt: installation.installedAt,
        lastUpdated: installation.lastUpdated,
        ...(installation.projectPath ? { projectPath: installation.projectPath } : {}),
        ...(!loaded
          ? { errors: ["Plugin manifest is invalid or installed payload is missing"] }
          : {}),
      };
    });
  for (const plugin of loadPluginsFromDirectories([]).plugins) {
    if (!plugin.source.endsWith("@skills-dir")) continue;
    rows.push({
      id: plugin.source,
      version: plugin.manifest.version ?? "unknown",
      scope: "user",
      enabled: settings[plugin.source] !== false,
      installPath: plugin.path,
    });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id) || a.scope.localeCompare(b.scope));
}

export function availablePluginRows() {
  const installed = new Set(installedPluginRows().map((row) => row.id));
  return listKnownMarketplaces().flatMap((marketplace) =>
    (getCachedManifest(marketplace.name)?.plugins ?? [])
      .filter((plugin) => !installed.has(`${plugin.name}@${marketplace.name}`))
      .map((plugin) => ({
        pluginId: `${plugin.name}@${marketplace.name}`,
        name: plugin.name,
        description: plugin.description,
        marketplaceName: marketplace.name,
        version: plugin.version,
        source: plugin.source,
        installCount: plugin.installCount,
      })),
  );
}

export function resolveMarketplaceTarget(
  target: string,
): { success: true; marketplace: string; name: string } | { success: false; message: string } {
  const parsed = parsePluginId(target);
  if (parsed) return { success: true, marketplace: parsed.marketplace, name: parsed.name };
  const matches = listKnownMarketplaces().filter((marketplace) =>
    getCachedManifest(marketplace.name)?.plugins.some((plugin) => plugin.name === target),
  );
  if (matches.length > 1)
    return {
      success: false,
      message: `Plugin "${target}" was found in multiple marketplaces: ${matches.map((m) => `${target}@${m.name}`).join(", ")}. Use plugin@marketplace to specify which one.`,
    };
  if (!matches.length)
    return { success: false, message: `Plugin "${target}" not found in any marketplace` };
  return { success: true, marketplace: matches[0]!.name, name: target };
}

export async function installFromMarketplace(
  target: string,
  scope: PluginInstallScope,
  config?: readonly string[],
  acceptCommand?: string,
): Promise<PluginOperationResult> {
  const resolved = resolveMarketplaceTarget(target);
  if (!resolved.success) return { ...resolved, failureCode: "op_failed" };
  const result = await installMarketplacePlugin(
    resolved.marketplace,
    resolved.name,
    scope,
    undefined,
    {
      config,
      acceptCommand,
    },
  );
  return {
    success: result.success,
    message: result.success
      ? `Successfully installed plugin: ${result.identity} (scope: ${scope})`
      : result.message,
    ...(result.identity ? { pluginId: result.identity } : {}),
    scope,
    ...(!result.success ? { failureCode: result.failureCode ?? "op_failed" } : {}),
    ...(result.shownCommand ? { shownCommand: result.shownCommand } : {}),
    ...(result.success && config?.length ? { configApplied: true } : {}),
  };
}

export async function installFromNpm(
  target: string,
  scope: PluginInstallScope,
  options: { registry?: string | undefined; config?: readonly string[] | undefined },
): Promise<PluginOperationResult> {
  const result = await installNpmPlugin(target.slice(0, -"@npm".length), scope, options);
  return {
    success: result.success,
    message: result.success
      ? `Successfully installed plugin: ${result.identity} (scope: ${scope})`
      : result.message,
    ...(result.identity ? { pluginId: result.identity } : {}),
    scope,
    ...(result.success && options.config?.length ? { configApplied: true } : {}),
    ...(!result.success ? { failureCode: "op_failed" } : {}),
  };
}

function resolveEnabledTarget(
  target: string,
  scope?: PluginInstallScope,
): PluginOperationResult & { id?: string } {
  let installed = lookupPluginInstallation(target, scope === undefined ? undefined : { scope });
  if (scope !== undefined && !installed.ok && installed.code === "PLUGIN_NOT_FOUND") {
    installed = lookupPluginInstallation(target);
  }
  if (installed.ok) {
    const id = installed.pluginId;
    const settingsScopes = [...EDITABLE_PLUGIN_SCOPES].reverse();
    const detected =
      settingsScopes.find((candidate) => enabledPluginsAtScope(candidate)[id] !== undefined) ??
      installed.installation.scope;
    const resolvedScope = scope ?? detected;
    const rank = (candidate: PluginInstallScope) => EDITABLE_PLUGIN_SCOPES.indexOf(candidate);
    const atScope = lookupPluginInstallation(id, { scope: resolvedScope });
    if (
      scope &&
      !atScope.ok &&
      enabledPluginsAtScope(scope)[id] === undefined &&
      rank(scope) < rank(installed.installation.scope)
    )
      return {
        success: false,
        failureCode: "not_installed_at_scope",
        installedScope: installed.installation.scope,
        message: `Plugin "${target}" is installed at ${installed.installation.scope} scope, not ${scope}. Use --scope ${installed.installation.scope} or omit --scope to auto-detect.`,
      };
    return { success: true, message: "", id, scope: resolvedScope };
  }
  const adopted = loadPluginsFromDirectories([]).plugins.filter((plugin) =>
    target.includes("@") ? plugin.source === target : plugin.name === target,
  );
  if (adopted.length === 1)
    return { success: true, message: "", id: adopted[0]!.source, scope: scope ?? "user" };
  return {
    success: false,
    failureCode:
      installed.code === "PLUGIN_AMBIGUOUS" || adopted.length > 1
        ? "ambiguous_plugin"
        : "plugin_not_found",
    message: formatPluginLookupFailure(installed),
  };
}

export async function changePluginEnabled(
  target: string,
  enabled: boolean,
  scope?: PluginInstallScope,
): Promise<PluginOperationResult> {
  const resolved = resolveEnabledTarget(target, scope);
  if (!resolved.success || !resolved.id || !resolved.scope) return resolved;
  const id = resolved.id;
  const current = scope
    ? (enabledPluginsAtScope(scope)[id] ?? readEnabledPlugins()[id])
    : readEnabledPlugins()[id];
  if ((current !== false) === enabled)
    return {
      success: false,
      message: `Plugin "${target}" is already ${enabled ? "enabled" : "disabled"}${scope ? ` at ${scope} scope` : ""}`,
      failureCode: "already_in_goal_state",
      alreadyInGoalState: true,
    };
  const isAdopted = parsePluginId(id)?.marketplace === "skills-dir";
  let result: PluginOperationResult;
  if (isAdopted) {
    await setEnabled(id, enabled, resolved.scope);
    result = { success: true, message: "" };
  } else result = await changeEnabledWithDependencies(id, enabled, resolved.scope);
  if (!result.success)
    return { ...result, failureCode: result.failureCode ?? "required_by_dependents" };
  return {
    success: true,
    pluginId: id,
    scope: resolved.scope,
    message: `Successfully ${enabled ? "enabled" : "disabled"} plugin: ${parsePluginId(id)?.name ?? id} (scope: ${resolved.scope})`,
  };
}

export async function disableAllPlugins(): Promise<PluginOperationResult> {
  const rows = installedPluginRows();
  const adopted = loadPluginsFromDirectories([]).plugins.filter((plugin) =>
    plugin.source.endsWith("@skills-dir"),
  );
  const ids = new Set([...rows.map((row) => row.id), ...adopted.map((plugin) => plugin.source)]);
  const effective = readEnabledPlugins();
  const toDisable = [...ids].filter((id) => {
    if (effective[id] === false) return false;
    try {
      assertPluginEnabledWrite(id, false);
      return true;
    } catch {
      return false;
    }
  });
  // Disable each declaration, not only the highest-precedence installation. A
  // lower installation must not reactivate when a project override is removed.
  for (const id of toDisable) {
    const scopes = EDITABLE_PLUGIN_SCOPES.filter(
      (scope) =>
        enabledPluginsAtScope(scope)[id] !== undefined ||
        rows.some((row) => row.id === id && row.scope === scope),
    );
    for (const scope of scopes.length ? scopes : (["user"] as const))
      writeEnabledPlugin(id, false, scope);
  }
  return {
    success: true,
    message: toDisable.length
      ? `Successfully disabled ${toDisable.length} plugin${toDisable.length === 1 ? "" : "s"}`
      : "No enabled plugins to disable",
  };
}

export async function uninstallAtScope(
  target: string,
  scope: PluginInstallScope,
  keepData = false,
): Promise<PluginOperationResult> {
  const lookup = lookupPluginInstallation(target, { scope });
  if (!lookup.ok)
    return { success: false, failureCode: "op_failed", message: formatPluginLookupFailure(lookup) };
  const dependents = reverseDependents(lookup.pluginId, registryDependencyPlugins());
  const result = await removePlugin(lookup.installation.installationId, { scope, keepData });
  return {
    success: result.success,
    message: result.success
      ? `Successfully uninstalled plugin: ${lookup.installation.pluginName} (scope: ${scope})${dependents.length ? ` — warning: required by ${dependents.join(", ")}` : ""}`
      : result.message,
    pluginId: lookup.pluginId,
    scope,
    ...(result.success ? { keptData: keepData } : { failureCode: "op_failed" }),
    ...(dependents.length ? { reverseDependents: dependents } : {}),
  };
}

export async function uninstallAndPrune(
  plan: DependencyPrunePlan,
  keepData = false,
): Promise<PluginOperationResult> {
  const scope = plan.target.scope;
  const result = await uninstallAtScope(plan.target.installationId, scope, keepData);
  if (!result.success) return result;
  const approved = new Set(plan.orphaned.map((entry) => entry.installationId));
  const pruned: string[] = [];
  for (const candidate of orphanedAutoDependencies(scope)) {
    if (!approved.has(candidate.installationId)) continue;
    if (
      !orphanedAutoDependencies(scope).some(
        (entry) => entry.installationId === candidate.installationId,
      )
    )
      continue;
    const removed = await uninstallAtScope(candidate.installationId, scope, keepData);
    if (!removed.success)
      return {
        ...removed,
        message: `${result.message}\nFailed to prune ${candidate.identity}: ${removed.message}`,
      };
    pruned.push(candidate.identity);
  }
  return {
    ...result,
    message: `${result.message}\n${pruned.length ? `Pruned ${pruned.length} orphaned auto-installed dependenc${pruned.length === 1 ? "y" : "ies"}: ${pruned.join(", ")}` : "No orphaned auto-installed dependencies to prune."}`,
  };
}

export async function updateAtScope(
  target: string,
  scope?: PluginInstallScope,
  acceptCommand?: string,
): Promise<PluginOperationResult> {
  const lookup = lookupPluginInstallation(target, scope ? { scope } : undefined);
  if (!lookup.ok)
    return { success: false, message: formatPluginLookupFailure(lookup), failureCode: "op_failed" };
  const oldVersion = lookup.installation.version;
  const result =
    lookup.installation.marketplace === "npm"
      ? await updateNpmPlugin(lookup.installation.pluginName, lookup.installation.scope)
      : await updateMarketplacePlugin(
          lookup.pluginId,
          lookup.installation.scope,
          lookup.installation.installationId,
          acceptCommand,
        );
  return {
    success: result.success,
    message: result.message,
    pluginId: lookup.pluginId,
    scope: lookup.installation.scope,
    ...(result.success
      ? {
          updateOutcome: result.changed === false ? "up_to_date" : "updated",
          oldVersion,
          newVersion: result.version,
        }
      : { failureCode: result.failureCode ?? "op_failed" }),
    ...(result.shownCommand ? { shownCommand: result.shownCommand } : {}),
  };
}
