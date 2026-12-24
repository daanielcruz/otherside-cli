import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import {
  canonicalProjectPath,
  createPluginId,
  type PluginInstallScope,
  parsePluginId,
} from "./identity.ts";
import {
  formatPluginLookupFailure,
  listPluginInstallations,
  lookupPluginInstallation,
} from "./installations.ts";
import { type LoadedPlugin, loadPluginFromDirectory } from "./loader.ts";
import * as plugins from "./registry.ts";
import { EDITABLE_PLUGIN_SCOPES, enabledPluginsAtScope, readEnabledPlugins } from "./settings.ts";

export interface DependencyPlugin {
  pluginId: string;
  plugin: LoadedPlugin;
  enabled: boolean;
}

/**
 * Qualify a manifest dependency entry against the declaring plugin. A bare
 * name inherits the declarer's marketplace; a `name@marketplace` entry stays
 * as written.
 */
export function qualifyDependency(dependency: string, declaringId: string): string {
  if (parsePluginId(dependency)) return dependency;
  const declarer = parsePluginId(declaringId);
  if (!declarer) return dependency;
  return createPluginId(dependency, declarer.marketplace);
}

function dependencyMatches(entry: string, declaringId: string, targetId: string): boolean {
  const qualified = qualifyDependency(entry, declaringId);
  if (qualified === targetId) return true;
  // A bare-name dependency also matches any installed plugin with that name.
  if (!parsePluginId(entry)) {
    const target = parsePluginId(targetId);
    if (target && target.name === entry) return true;
  }
  return false;
}

/** Enabled plugins (excluding the target) whose manifest requires the target. */
export function reverseDependents(targetId: string, all: readonly DependencyPlugin[]): string[] {
  return all
    .filter(
      (candidate) =>
        candidate.enabled &&
        candidate.pluginId !== targetId &&
        (candidate.plugin.manifest.dependencies ?? []).some((entry) =>
          dependencyMatches(entry, candidate.pluginId, targetId),
        ),
    )
    .map((candidate) => candidate.plugin.manifest.name);
}

/**
 * Transitive dependency closure of the target across the installed set.
 * Returns the installed dependency ids (deduped, target excluded) and the
 * entries that resolve to nothing installed.
 */
export function dependencyClosure(
  targetId: string,
  all: readonly DependencyPlugin[],
): { closure: string[]; missing: string[] } {
  const byId = new Map(all.map((entry) => [entry.pluginId, entry]));
  const byName = new Map(all.map((entry) => [entry.plugin.manifest.name, entry]));
  const resolve = (id: string): DependencyPlugin | undefined => {
    const exact = byId.get(id);
    if (exact) return exact;
    return parsePluginId(id) ? undefined : byName.get(id);
  };
  const seen = new Set<string>([targetId]);
  const closure: string[] = [];
  const missing: string[] = [];
  const queue = (resolve(targetId)?.plugin.manifest.dependencies ?? []).map((entry) => ({
    entry,
    declaringId: targetId,
  }));
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const qualified = qualifyDependency(item.entry, item.declaringId);
    const resolved = resolve(qualified) ?? resolve(item.entry);
    if (!resolved) {
      if (!seen.has(qualified)) {
        seen.add(qualified);
        missing.push(qualified);
      }
      continue;
    }
    if (seen.has(resolved.pluginId)) continue;
    seen.add(resolved.pluginId);
    closure.push(resolved.pluginId);
    for (const entry of resolved.plugin.manifest.dependencies ?? []) {
      queue.push({ entry, declaringId: resolved.pluginId });
    }
  }
  return { closure, missing };
}

/** Registry-backed view of every loaded plugin with its enabled setting. */
export function registryDependencyPlugins(): DependencyPlugin[] {
  const all = new Map(
    plugins
      .list()
      .map(({ pluginId, plugin }) => [
        String(pluginId),
        { pluginId: String(pluginId), plugin, enabled: plugins.isEnabledSetting(pluginId) },
      ]),
  );
  const settings = readEnabledPlugins();
  const cwd = canonicalProjectPath(getTrackedCwd());
  for (const installation of listPluginInstallations()) {
    if (installation.scope !== "user" && installation.projectPath !== cwd) continue;
    if (all.has(installation.identity)) continue;
    const plugin = loadPluginFromDirectory(installation.installPath, installation.identity, {
      requireManifest: true,
    });
    if (plugin)
      all.set(installation.identity, {
        pluginId: installation.identity,
        plugin,
        enabled: settings[installation.identity] !== false,
      });
  }
  return [...all.values()];
}

export function requiredByWarning(dependents: readonly string[]): string {
  if (dependents.length === 0) return "";
  return ` — warning: required by ${dependents.join(", ")}`;
}

export interface EnabledChangeResult {
  success: boolean;
  message: string;
  reverseDependents?: string[];
  pluginId?: string;
  scope?: PluginInstallScope;
  failureCode?: string;
  alreadyInGoalState?: boolean;
  installedScope?: PluginInstallScope;
  /** Names of the installed dependencies an enable turned on alongside its target. */
  enabledDependencies?: string[];
}

/** ` (also enabled 2 dependencies: a, b)`, or nothing when the enable turned on only its target. */
export function alsoEnabledText(names: readonly string[]): string {
  if (names.length === 0) return "";
  const noun = names.length === 1 ? "dependency" : "dependencies";
  return ` (also enabled ${names.length} ${noun}: ${names.join(", ")})`;
}

/**
 * Enable/disable a plugin with dependency semantics: disabling is blocked
 * while enabled plugins still require the target; enabling also enables the
 * target's installed dependency closure.
 */
export async function changeEnabledWithDependencies(
  target: string,
  enabled: boolean,
  scope?: PluginInstallScope,
): Promise<EnabledChangeResult> {
  const resolved = plugins.resolvePlugin(target);
  const installed = lookupPluginInstallation(target);
  if (!resolved.ok && !installed.ok)
    return {
      success: false,
      message: formatPluginLookupFailure(installed),
      failureCode: installed.code === "PLUGIN_AMBIGUOUS" ? "ambiguous_plugin" : "plugin_not_found",
    };
  const pluginId = resolved.ok ? resolved.pluginId : installed.ok ? installed.pluginId : target;
  scope ??=
    [...EDITABLE_PLUGIN_SCOPES]
      .reverse()
      .find((candidate) => enabledPluginsAtScope(candidate)[pluginId] !== undefined) ??
    (installed.ok ? installed.installation.scope : "user");
  const name = parsePluginId(pluginId)?.name ?? pluginId;
  const all = registryDependencyPlugins();

  if (!enabled) {
    const dependents = reverseDependents(pluginId, all);
    if (dependents.length > 0) {
      return {
        success: false,
        message: `${name} is still required by ${dependents.join(", ")}. Disable ${
          dependents.length === 1 ? "that plugin" : "those plugins"
        } first, or disable them together in /plugins.`,
        reverseDependents: dependents,
      };
    }
    const changed = await plugins.setEnabled(pluginId, false, scope);
    return changed
      ? { success: true, message: `Disabled plugin ${pluginId}. Run /reload to activate.` }
      : { success: false, message: `Plugin not found: ${target}` };
  }

  const { closure, missing } = dependencyClosure(pluginId, all);
  if (missing.length)
    return {
      success: false,
      failureCode: "dependency_missing",
      message: `${name} depends on ${missing.join(", ")}, which ${missing.length === 1 ? "is" : "are"} not installed. Install ${missing.length === 1 ? "it" : "them"} first.`,
    };
  const toEnable = closure.filter((id) => {
    const entry = all.find((candidate) => candidate.pluginId === id);
    return entry !== undefined && !entry.enabled;
  });
  const changed = await plugins.setEnabled(pluginId, true, scope);
  if (!changed) return { success: false, message: `Plugin not found: ${target}` };
  for (const id of toEnable) await plugins.setEnabled(id, true, scope);
  const enabledDependencies = toEnable.map((id) => parsePluginId(id)?.name ?? id);
  return {
    success: true,
    message: `Enabled plugin ${pluginId}${alsoEnabledText(enabledDependencies)}. Run /reload to activate.`,
    enabledDependencies,
  };
}
