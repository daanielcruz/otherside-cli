import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { hasFrontmatterFence, parseFrontmatter } from "@/engine/agents/frontmatter.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { type DirectoryValidation, validateDirectorySubmission } from "./directory-validation.ts";
import { PluginManifestSchema } from "./manifest.ts";
import { isWithinRoot, parseMarketplaceManifest } from "./marketplace-manifest.ts";
import { isRecord } from "./settings.ts";

export interface ValidationIssue {
  path: string;
  message: string;
  code: null;
}
export interface ValidationEntry {
  file: string;
  type: string;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  notes: string[];
}
export interface ValidationReport {
  success: boolean;
  strict: boolean;
  target: string;
  manifest: ValidationEntry | null;
  contents: ValidationEntry[];
  advice: unknown[];
  directory: DirectoryValidation | null;
}

function entry(file: string, type: string): ValidationEntry {
  return { file, type, errors: [], warnings: [], notes: [] };
}
function issue(path: string, message: string): ValidationIssue {
  return { path, message, code: null };
}
function readJson(file: string, result: ValidationEntry): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    result.errors.push(
      issue(
        file,
        `Failed to parse JSON: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
    return undefined;
  }
}

function validateManifest(file: string, type: string): ValidationEntry {
  const result = entry(file, type);
  const raw = readJson(file, result);
  if (raw === undefined) return result;
  if (!isRecord(raw)) {
    result.errors.push(issue("", "Manifest must be a JSON object"));
    return result;
  }
  if (type === "plugin") {
    const parsed = PluginManifestSchema.safeParse(raw);
    if (!parsed.success)
      for (const error of parsed.error.issues)
        result.errors.push(issue(error.path.join("."), error.message));
    const known = new Set([
      ...Object.keys(PluginManifestSchema.shape),
      "$schema",
      "license",
      "keywords",
      "userConfig",
      "channels",
      "defaultEnabled",
      "bin",
      "icon",
      "privacyPolicyUrl",
      "supportUrl",
      "termsOfServiceUrl",
      "screenshots",
    ]);
    for (const key of Object.keys(raw))
      if (!known.has(key)) result.warnings.push(issue(key, `Unrecognized key: "${key}"`));
    for (const key of ["version", "description", "author"])
      if (raw[key] === undefined)
        result.warnings.push(issue(key, `Missing recommended field: ${key}`));
    if (typeof raw.version === "string" && !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(raw.version))
      result.warnings.push(
        issue("version", "Version should follow semantic versioning (e.g. 1.0.0)"),
      );
  } else {
    const manifest = parseMarketplaceManifest(raw);
    if (!manifest)
      result.errors.push(
        issue("", "Invalid marketplace manifest: expected a name and plugins array"),
      );
    else {
      if (Array.isArray(raw.plugins) && manifest.plugins.length !== raw.plugins.length)
        result.errors.push(
          issue("plugins", "One or more plugin entries have an invalid name or source"),
        );
      const seen = new Set<string>();
      for (const plugin of manifest.plugins) {
        if (seen.has(plugin.name))
          result.errors.push(issue("plugins", `Duplicate plugin name: ${plugin.name}`));
        seen.add(plugin.name);
      }
    }
    if (!isRecord(raw.owner) || typeof raw.owner.name !== "string")
      result.errors.push(issue("owner.name", "Marketplace owner name is required"));
    for (const key of Object.keys(raw))
      if (!["$schema", "name", "owner", "plugins", "metadata"].includes(key))
        result.warnings.push(issue(key, `Unrecognized key: "${key}"`));
  }
  return result;
}

function component(file: string, type: string): ValidationEntry {
  const result = entry(file, type);
  const text = readFileSync(file, "utf8");
  if (!hasFrontmatterFence(text)) {
    result.warnings.push(issue("frontmatter", "Missing YAML frontmatter"));
    return result;
  }
  try {
    const parsed = parseFrontmatter(text);
    for (const key of type === "command" ? ["description"] : ["name", "description"])
      if (!parsed.fields[key])
        result.warnings.push(issue(key, `Missing recommended field: ${key}`));
    if (!parsed.body.trim()) result.warnings.push(issue("body", "Component body is empty"));
  } catch (error) {
    result.errors.push(
      issue("frontmatter", error instanceof Error ? error.message : String(error)),
    );
  }
  return result;
}

function scanComponents(root: string): ValidationEntry[] {
  const results: ValidationEntry[] = [];
  function walk(dir: string, type: string, depth = 0): void {
    if (depth > 16 || !existsSync(dir) || !statSync(dir).isDirectory() || !isWithinRoot(root, dir))
      return;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const file = join(dir, name);
      if (!isWithinRoot(root, file)) continue;
      if (statSync(file).isDirectory()) walk(file, type, depth + 1);
      else if (type === "skill" ? name === "SKILL.md" : name.endsWith(".md"))
        results.push(component(file, type));
    }
  }
  if (existsSync(join(root, "SKILL.md"))) results.push(component(join(root, "SKILL.md"), "skill"));
  for (const [directory, type] of [
    ["skills", "skill"],
    ["agents", "agent"],
    ["commands", "command"],
  ] as const) {
    walk(join(root, directory), type);
    walk(join(root, ".otherside", directory), type);
  }
  return results;
}

function validateReferences(root: string, raw: Record<string, unknown>): ValidationEntry[] {
  const results: ValidationEntry[] = [];
  const files = new Map<string, "hooks" | "mcpServers" | "lspServers">();
  for (const [field, fallback] of [
    ["hooks", "hooks/hooks.json"],
    ["mcpServers", ".mcp.json"],
    ["lspServers", ".lsp.json"],
  ] as const) {
    if (existsSync(join(root, fallback))) files.set(join(root, fallback), field);
    const values = Array.isArray(raw[field]) ? raw[field] : [raw[field]];
    for (const value of values)
      if (typeof value === "string") files.set(resolve(root, value), field);
  }
  for (const [file, field] of files) {
    const result = entry(
      file,
      field === "mcpServers" ? "mcp" : field === "lspServers" ? "lsp" : "hooks",
    );
    results.push(result);
    if (!isWithinRoot(root, file)) {
      result.errors.push(issue(field, "Referenced path escapes plugin directory"));
      continue;
    }
    if (!existsSync(file)) {
      result.errors.push(issue(field, `File not found: ${file}`));
      continue;
    }
    const value = readJson(file, result);
    if (value === undefined) continue;
    const wrapped =
      isRecord(value) && field === "hooks" && isRecord(value.hooks)
        ? value.hooks
        : isRecord(value) && field === "mcpServers" && isRecord(value.mcpServers)
          ? value.mcpServers
          : value;
    const parsed = PluginManifestSchema.shape[field].safeParse(wrapped);
    if (!parsed.success)
      for (const error of parsed.error.issues)
        result.errors.push(issue(error.path.join("."), error.message));
  }
  for (const field of ["skills", "commands", "agents", "outputStyles"] as const) {
    const values = Array.isArray(raw[field]) ? raw[field] : [raw[field]];
    for (const value of values) {
      if (typeof value !== "string") continue;
      const file = resolve(root, value);
      if (!isWithinRoot(root, file) || !existsSync(file)) {
        const result = entry(file, "plugin");
        result.errors.push(
          issue(
            field,
            !isWithinRoot(root, file)
              ? "Referenced path escapes plugin directory"
              : `Path not found: ${value}`,
          ),
        );
        results.push(result);
      }
    }
  }
  return results;
}

export function validatePluginTarget(
  target: string,
  options: { strict?: boolean; profile?: string | undefined } = {},
): ValidationReport {
  const path = resolve(getTrackedCwd(), target);
  const report: ValidationReport = {
    success: false,
    strict: options.strict === true,
    target: path,
    manifest: null,
    contents: [],
    advice: [],
    directory: null,
  };
  if (!existsSync(path)) {
    report.manifest = entry(path, "plugin");
    report.manifest.errors.push(issue(path, `Path does not exist: ${path}`));
    return report;
  }
  let file = path;
  if (statSync(path).isDirectory())
    file =
      [
        join(path, ".claude-plugin/plugin.json"),
        join(path, ".claude-plugin/marketplace.json"),
        join(path, "plugin.json"),
        join(path, "marketplace.json"),
      ].find((candidate) => existsSync(candidate)) ?? "";
  if (file) {
    const type = basename(file) === "marketplace.json" ? "marketplace" : "plugin";
    report.target = file;
    report.manifest = validateManifest(file, type);
    if (type === "plugin") {
      const root =
        basename(dirname(file)) === ".claude-plugin" ? dirname(dirname(file)) : dirname(file);
      report.contents = scanComponents(root);
      if (report.manifest.errors.length === 0) {
        const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (isRecord(raw)) report.contents.push(...validateReferences(root, raw));
      }
    }
  } else {
    report.contents = scanComponents(path);
    if (report.contents.length === 0) {
      report.manifest = entry(path, "plugin");
      report.manifest.errors.push(
        issue(
          path,
          "No plugin or marketplace manifest found, and no skills, agents, or commands to validate",
        ),
      );
    }
  }
  const pluginRoot =
    file && basename(file) === "plugin.json" && basename(dirname(file)) === ".claude-plugin"
      ? dirname(dirname(file))
      : undefined;
  if (pluginRoot || options.profile)
    report.directory = validateDirectorySubmission(pluginRoot ?? path, options);
  const entries = [...(report.manifest ? [report.manifest] : []), ...report.contents];
  report.success =
    !report.directory?.failure &&
    entries.every(
      (result) => result.errors.length === 0 && (!report.strict || result.warnings.length === 0),
    );
  return report;
}
