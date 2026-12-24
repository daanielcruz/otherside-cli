import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { markInternalWrite } from "@/kernel/config/internal-writes.ts";
import { readPolicyRaw, resolveConfig } from "@/kernel/config/resolver.ts";
import {
  projectSettingsPath,
  userSettingsPath,
  writeProjectSettings,
} from "@/kernel/config/scope.ts";
import { currentSessionOverride } from "@/kernel/config/session-override.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export { isRecord } from "@/kernel/std/value-guards.ts";

import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { type PluginInstallScope, parsePluginId } from "./identity.ts";

export { PLUGIN_INSTALL_SCOPES as EDITABLE_PLUGIN_SCOPES } from "./identity.ts";

import { PLUGIN_INSTALL_SCOPES as EDITABLE_PLUGIN_SCOPES } from "./identity.ts";

export function pluginSettingsPath(scope: PluginInstallScope, cwd = getTrackedCwd()): string {
  return scope === "user" ? userSettingsPath() : projectSettingsPath(cwd, scope);
}

export function readPluginSettings(
  scope: PluginInstallScope,
  cwd = getTrackedCwd(),
): Record<string, unknown> {
  const path = pluginSettingsPath(scope, cwd);
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Cannot read invalid or unreadable settings file: ${path}`);
  }
  if (!isRecord(value)) throw new Error(`Invalid settings at ${path}: expected a JSON object`);
  return value;
}

/** Plugin-owned settings use the same locked, atomic path at every scope. */
export function updatePluginSettings(
  scope: PluginInstallScope,
  mutate: (settings: Record<string, unknown>) => void,
  cwd = getTrackedCwd(),
): void {
  if (scope !== "user") {
    writeProjectSettings(cwd, scope, (settings) => {
      // The kernel preserves unknown settings, while the engine owns these keys.
      const next: Record<string, unknown> = { ...settings };
      mutate(next);
      Object.assign(settings, next);
      for (const key of Object.keys(settings))
        if (!Object.hasOwn(next, key)) Reflect.deleteProperty(settings, key);
    });
    return;
  }
  const path = pluginSettingsPath(scope, cwd);
  mkdirSync(dirname(path), { recursive: true });
  withFileLockSync(path, () => {
    const settings = readPluginSettings(scope, cwd);
    mutate(settings);
    markInternalWrite(path);
    atomicWriteFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  });
}

export function enabledPluginsAtScope(
  scope: PluginInstallScope,
  cwd = getTrackedCwd(),
): Record<string, boolean> {
  const raw = readPluginSettings(scope, cwd).enabledPlugins;
  if (raw === undefined) return {};
  if (!isRecord(raw) || Object.values(raw).some((value) => typeof value !== "boolean")) {
    throw new Error(`Invalid enabledPlugins in ${pluginSettingsPath(scope, cwd)}`);
  }
  return Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
}

export function readEnabledPlugins(cwd = getTrackedCwd()): Record<string, boolean> {
  // Validate raw editable files before the tolerant runtime resolver reads them.
  for (const scope of EDITABLE_PLUGIN_SCOPES) enabledPluginsAtScope(scope, cwd);
  return resolveConfig(cwd, currentSessionOverride()).enabledPlugins ?? {};
}

export function managedPluginValue(id: string): boolean | undefined {
  const policy = readPolicyRaw().enabledPlugins;
  const value = isRecord(policy) ? policy[id] : undefined;
  return typeof value === "boolean" ? value : undefined;
}

export function assertPluginEnabledWrite(id: string, enabled: boolean): void {
  const policy = managedPluginValue(id);
  if (policy !== undefined && policy !== enabled)
    throw new Error(
      `Plugin "${id}" is ${policy ? "required" : "blocked"} by your organization's policy and cannot be ${enabled ? "enabled" : "disabled"}.`,
    );
  const session = currentSessionOverride()?.enabledPlugins?.[id];
  if (policy === undefined && session !== undefined && session !== enabled)
    throw new Error(
      `Plugin "${id}" is overridden by session settings and cannot be ${enabled ? "enabled" : "disabled"} at an editable scope.`,
    );
}

export function writeEnabledPlugin(
  target: string,
  enabled: boolean | undefined,
  scope: PluginInstallScope = "user",
  cwd = getTrackedCwd(),
): void {
  if (enabled !== undefined) assertPluginEnabledWrite(target, enabled);
  updatePluginSettings(
    scope,
    (settings) => {
      const entries = enabledPluginsAtScope(scope, cwd);
      const name = parsePluginId(target)?.name;
      if (name) delete entries[name];
      if (enabled === undefined) delete entries[target];
      else entries[target] = enabled;
      settings.enabledPlugins = entries;
    },
    cwd,
  );
}
