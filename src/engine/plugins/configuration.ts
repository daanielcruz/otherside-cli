import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { encodePluginPathSegment } from "./installations.ts";
import type { PluginManifest, UserConfigOption } from "./manifest.ts";
import { EDITABLE_PLUGIN_SCOPES, readPluginSettings, updatePluginSettings } from "./settings.ts";

type OptionValue = string | boolean | number | string[];
export interface PluginConfiguration {
  options: Record<string, OptionValue>;
  secrets: Record<string, OptionValue>;
}

function secretPath(id: string): string {
  return join(configRoot(), "plugins", "config", `${encodePluginPathSegment(id)}.json`);
}
function values(raw: unknown): Record<string, OptionValue> {
  if (!isRecord(raw)) return {};
  const parsed: Record<string, OptionValue> = {};
  for (const [key, value] of Object.entries(raw))
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      typeof value === "number" ||
      (Array.isArray(value) && value.every((item) => typeof item === "string"))
    )
      parsed[key] = value;
  return parsed;
}
export function readPluginConfiguration(
  id: string,
  includeSecrets = false,
): Record<string, OptionValue> {
  const out: Record<string, OptionValue> = {};
  for (const scope of EDITABLE_PLUGIN_SCOPES) {
    const configs = readPluginSettings(scope).pluginConfigs;
    const config = isRecord(configs) ? configs[id] : undefined;
    if (isRecord(config)) Object.assign(out, values(config.options));
  }
  const path = secretPath(id);
  if (includeSecrets && existsSync(path))
    Object.assign(out, values(JSON.parse(readFileSync(path, "utf8"))));
  return out;
}
function parseValue(key: string, value: string, schema: UserConfigOption): OptionValue {
  if (/[\r\n\x00]/.test(value))
    throw new Error(`Invalid --config ${key}: values must be single-line strings`);
  if (schema.type === "boolean") {
    if (value !== "true" && value !== "false")
      throw new Error(`Invalid --config ${key}: expected true or false`);
    return value === "true";
  }
  if (schema.type === "number") {
    const number = Number(value);
    if (
      !value.trim() ||
      !Number.isFinite(number) ||
      (schema.min !== undefined && number < schema.min) ||
      (schema.max !== undefined && number > schema.max)
    )
      throw new Error(
        `Invalid --config ${key}: expected a number${schema.min === undefined ? "" : ` >= ${schema.min}`}${schema.max === undefined ? "" : ` <= ${schema.max}`}`,
      );
    return number;
  }
  if (schema.multiple) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`Invalid --config ${key}: expected a JSON array of strings`);
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string"))
      throw new Error(`Invalid --config ${key}: expected a JSON array of strings`);
    return parsed;
  }
  if (schema.options && !schema.options.includes(value))
    throw new Error(`Invalid --config ${key}: expected one of ${schema.options.join(", ")}`);
  if ((schema.type === "file" || schema.type === "directory") && value) {
    if (
      !existsSync(value) ||
      (schema.type === "file" ? !statSync(value).isFile() : !statSync(value).isDirectory())
    )
      throw new Error(`Invalid --config ${key}: ${schema.type} not found`);
  }
  return value;
}

export function preparePluginConfiguration(
  id: string,
  manifest: PluginManifest,
  assignments: readonly string[],
): PluginConfiguration {
  const schema = manifest.userConfig ?? {};
  const supplied = new Map<string, string>();
  for (const assignment of assignments) {
    const equals = assignment.indexOf("=");
    if (equals < 1) throw new Error(`Invalid --config '${assignment}'. Expected key=value`);
    const key = assignment.slice(0, equals);
    if (!Object.hasOwn(schema, key))
      throw new Error(`Unknown configuration option '${key}' for plugin ${id}`);
    supplied.set(key, assignment.slice(equals + 1));
  }
  const existing = readPluginConfiguration(id, true);
  const prepared: PluginConfiguration = { options: {}, secrets: {} };
  for (const [key, field] of Object.entries(schema)) {
    const input = supplied.get(key);
    const value =
      input === undefined ? (existing[key] ?? field.default) : parseValue(key, input, field);
    if (
      field.required &&
      (value === undefined || value === "" || (Array.isArray(value) && value.length === 0))
    )
      throw new Error(`Missing required configuration option '${key}'. Use --config ${key}=value`);
    if (value !== undefined) (field.sensitive ? prepared.secrets : prepared.options)[key] = value;
  }
  return prepared;
}

export function savePluginConfiguration(id: string, prepared: PluginConfiguration): void {
  // Sensitive options live in a private plugin-only store, never in project settings.
  if (Object.keys(prepared.secrets).length) {
    const path = secretPath(id);
    mkdirSync(dirname(path), { recursive: true });
    withFileLockSync(path, () =>
      atomicWriteFileSync(path, `${JSON.stringify(prepared.secrets)}\n`),
    );
  }
  updatePluginSettings("user", (settings) => {
    const configs = settings.pluginConfigs;
    if (configs !== undefined && !isRecord(configs))
      throw new Error("Invalid pluginConfigs in user settings");
    settings.pluginConfigs = { ...(configs ?? {}), [id]: { options: prepared.options } };
  });
}

export function deletePluginConfiguration(id: string): void {
  for (const scope of EDITABLE_PLUGIN_SCOPES) {
    const configs = readPluginSettings(scope).pluginConfigs;
    if (!isRecord(configs) || !Object.hasOwn(configs, id)) continue;
    updatePluginSettings(scope, (settings) => {
      const next = { ...configs };
      delete next[id];
      settings.pluginConfigs = next;
    });
  }
  const path = secretPath(id);
  if (existsSync(path)) withFileLockSync(path, () => rmSync(path));
}

export function substitutePluginConfiguration(
  text: string,
  id: string,
  includeSecrets = false,
): string {
  if (!text.includes("${user_config.")) return text;
  const config = readPluginConfiguration(id, includeSecrets);
  return text.replace(/\$\{user_config\.([^}]+)\}/g, (match, key: string) => {
    const value = config[key];
    return value === undefined ? match : Array.isArray(value) ? value.join(" ") : String(value);
  });
}
