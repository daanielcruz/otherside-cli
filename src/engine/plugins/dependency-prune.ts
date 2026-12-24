import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { qualifyDependency } from "./dependencies.ts";
import {
  canonicalProjectPath,
  type InstallationId,
  type PluginInstallScope,
  parsePluginId,
} from "./identity.ts";
import {
  formatPluginLookupFailure,
  listPluginInstallations,
  lookupPluginInstallation,
  type PluginInstallation,
} from "./installations.ts";
import { loadPluginFromDirectory } from "./loader.ts";
import { managedPluginValue } from "./settings.ts";

export interface DependencyPrunePlan {
  target: PluginInstallation;
  orphaned: PluginInstallation[];
}

/** Unknown provenance is manual. Reachability from every remaining manual root
 * protects dependencies across scopes and keeps cycles orphaned as a group. */
export function planDependencyPrune(
  target: string,
  scope: PluginInstallScope,
): DependencyPrunePlan {
  const lookup = lookupPluginInstallation(target, { scope });
  if (!lookup.ok) throw new Error(formatPluginLookupFailure(lookup));
  return {
    target: lookup.installation,
    orphaned: orphanedAutoDependencies(scope, lookup.installation.installationId),
  };
}

export function orphanedAutoDependencies(
  scope: PluginInstallScope,
  excluded?: InstallationId,
): PluginInstallation[] {
  const cwd = canonicalProjectPath(getTrackedCwd());
  const remaining = listPluginInstallations().filter(
    (entry) =>
      entry.installationId !== excluded &&
      (scope === "user" || entry.scope === "user" || entry.projectPath === cwd),
  );
  const byId = new Map<string, PluginInstallation[]>();
  for (const entry of remaining)
    byId.set(entry.identity, [...(byId.get(entry.identity) ?? []), entry]);
  const roots = remaining
    .filter((entry) => entry.autoInstalled !== true || managedPluginValue(entry.identity) === true)
    .map((entry) => entry.identity);
  const reachable = new Set<string>();
  const queue: string[] = [...roots];
  while (queue.length) {
    const id = queue.shift()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    for (const entry of byId.get(id) ?? []) {
      const plugin = loadPluginFromDirectory(entry.installPath, id, { requireManifest: true });
      // A damaged retained root must not make its unknown dependencies disposable.
      if (!plugin) return [];
      for (const dependency of plugin.manifest.dependencies ?? []) {
        const qualified = qualifyDependency(dependency, id);
        if (byId.has(qualified)) queue.push(qualified);
        else if (!parsePluginId(dependency))
          for (const candidate of remaining)
            if (candidate.pluginName === dependency) queue.push(candidate.identity);
      }
    }
  }
  return remaining
    .filter(
      (entry) =>
        entry.scope === scope && entry.autoInstalled === true && !reachable.has(entry.identity),
    )
    .sort((a, b) => a.identity.localeCompare(b.identity));
}
