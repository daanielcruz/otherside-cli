import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { markInternalWrite } from "@/kernel/config/internal-writes.ts";
import { projectSettingsPath, writeProjectSettings } from "@/kernel/config/scope.ts";
import { clearOAuthRecord, sameOAuthEndpoint } from "@/kernel/mcp/oauth/token-store.ts";
import type { McpJsonConfig, McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { loadProjectMcpServerStatuses, type ProjectMcpServerStatus } from "./project-trust.ts";
import { expandServerEnvironment, parseServer, validateMcpServerConfig } from "./server-config.ts";
import { isMcpServerPermittedByPolicy } from "./server-policy.ts";
import { loadDisabledMcpServers } from "./server-settings.ts";

export {
  approveProjectMcpServer,
  isProjectMcpTrusted,
  loadProjectMcpServerStatuses,
  type ProjectMcpServerStatus,
  readProjectMcpServerStatus,
  rejectProjectMcpServer,
  resetProjectMcpChoices,
  setProjectMcpTrusted,
} from "./project-trust.ts";
export { parseMcpServerSpec, parseServer } from "./server-config.ts";
export { isMcpServerDenied, isMcpServerPermittedByPolicy } from "./server-policy.ts";
export {
  disableMcpServer,
  enableMcpServer,
  loadDisabledMcpServers,
} from "./server-settings.ts";
// Precedence (lowest to highest): plugin < user < approved project < local.
// "local" is the current project's untracked settings.local.json — personal
// to this checkout, never shared via .mcp.json, and not subject to project
// trust prompting (see loadEnabledMcpConfig). "dynamic" servers come from
// plugins and the --mcp-config flag: configured in memory, no file on disk.
export const MCP_CONFIG_SCOPES = ["local", "user", "project"] as const;
export type WritableMcpScope = (typeof MCP_CONFIG_SCOPES)[number];
export type McpScope = WritableMcpScope | "dynamic";

export interface McpConfigSource {
  scope: McpScope;
  path?: string;
}

let pluginMcpServersProvider: () => Record<string, McpServerConfig> = () => ({});

export function setPluginMcpServersProvider(fn: () => Record<string, McpServerConfig>): void {
  pluginMcpServersProvider = fn;
}

export interface LoadedMcpConfig {
  config: McpJsonConfig;
  sources: Record<string, McpConfigSource>;
}

function userMcpJsonChain(): string[] {
  const root = configRoot();
  return [join(root, "mcp.json"), join(root, ".mcp.json")];
}

export function mcpConfigPath(cwd: string, scope: WritableMcpScope): string {
  if (scope === "local") return projectSettingsPath(cwd, "local");
  if (scope === "project") return join(cwd, ".mcp.json");
  return userMcpJsonChain().filter(existsSync).at(-1) ?? userMcpJsonChain()[0]!;
}

function writablePaths(cwd: string, scope: WritableMcpScope): string[] {
  return scope === "user" ? userMcpJsonChain() : [mcpConfigPath(cwd, scope)];
}

/** Why a change to MCP configuration was refused; the message is the sentence to show. */
export type McpConfigRefusalKind = "name" | "invalid" | "policy" | "conflict" | "unreadable";

export class McpConfigRefusal extends Error {
  constructor(
    readonly kind: McpConfigRefusalKind,
    message: string,
    /** The server the refusal is about, when it is about one. */
    readonly server?: string,
  ) {
    super(message);
  }
}

function readConfigForWrite(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new McpConfigRefusal(
      "unreadable",
      `Cannot modify invalid or unreadable JSON file: ${path}`,
    );
  }
  if (!isRecord(raw) || (raw.mcpServers !== undefined && !isRecord(raw.mcpServers))) {
    throw new McpConfigRefusal(
      "unreadable",
      `Invalid MCP configuration in ${path}: expected an object with mcpServers`,
    );
  }
  return raw;
}

function removalPaths(cwd: string, scope: WritableMcpScope): string[] {
  return scope === "project" ? projectMcpJsonChain(cwd).reverse() : writablePaths(cwd, scope);
}

export function mcpRemovalPath(cwd: string, name: string, scope: WritableMcpScope): string {
  return (
    removalPaths(cwd, scope).find((path) => {
      const raw = readConfigForWrite(path);
      return isRecord(raw.mcpServers) && Object.hasOwn(raw.mcpServers, name);
    }) ?? mcpConfigPath(cwd, scope)
  );
}

export function configuredMcpScopes(cwd: string, name: string): WritableMcpScope[] {
  return MCP_CONFIG_SCOPES.filter((scope) =>
    removalPaths(cwd, scope).some((path) => {
      const raw = readConfigForWrite(path);
      return isRecord(raw.mcpServers) && Object.hasOwn(raw.mcpServers, name);
    }),
  );
}

const SERVER_NAME = /^[a-zA-Z0-9_-]+$/;

function definedIn(cwd: string, scope: WritableMcpScope, name: string): boolean {
  return writablePaths(cwd, scope).some((path) => {
    const raw = readConfigForWrite(path);
    return isRecord(raw.mcpServers) && Object.hasOwn(raw.mcpServers, name);
  });
}

/** One server to add: its name and its entry exactly as it is to be stored. */
export interface McpEntryAddition {
  name: string;
  entry: unknown;
}

/** The validated definition of an entry under this name; refused unless the policy allows it. */
function admitDefinition(cwd: string, { name, entry }: McpEntryAddition): McpServerConfig {
  if (!SERVER_NAME.test(name)) {
    throw new McpConfigRefusal(
      "name",
      `Invalid name ${name}. Names can only contain letters, numbers, hyphens, and underscores.`,
      name,
    );
  }
  let config: McpServerConfig;
  try {
    config = validateMcpServerConfig(entry);
  } catch (error) {
    throw new McpConfigRefusal("invalid", (error as Error).message, name);
  }
  if (!isMcpServerPermittedByPolicy(cwd, name, config)) {
    throw new McpConfigRefusal(
      "policy",
      `Cannot add MCP server "${name}": not allowed by enterprise policy`,
      name,
    );
  }
  return config;
}

/** The validated definition of a server that may be added to the scope; refused otherwise. */
function admitServer(
  cwd: string,
  scope: WritableMcpScope,
  addition: McpEntryAddition,
): McpServerConfig {
  const config = admitDefinition(cwd, addition);
  const { name } = addition;
  if (definedIn(cwd, scope, name)) {
    throw new McpConfigRefusal(
      "conflict",
      `MCP server ${name} already exists in ${scope === "project" ? ".mcp.json" : `${scope} config`}`,
      name,
    );
  }
  return config;
}

function writeEntries(
  cwd: string,
  scope: WritableMcpScope,
  entries: Record<string, unknown>,
): string {
  const path = mcpConfigPath(cwd, scope);
  mutateMcpFile(cwd, scope, path, (raw) => {
    const servers = isRecord(raw.mcpServers) ? raw.mcpServers : {};
    for (const name of Object.keys(entries))
      if (Object.hasOwn(servers, name))
        throw new McpConfigRefusal(
          "conflict",
          `MCP server ${name} already exists in ${scope} config`,
          name,
        );
    raw.mcpServers = { ...servers, ...entries };
  });
  return path;
}

/** The definitions `addMcpEntries` would store, refused for the same reasons, without writing. */
export function admitMcpEntries(
  cwd: string,
  scope: WritableMcpScope,
  additions: McpEntryAddition[],
): Record<string, McpServerConfig> {
  return Object.fromEntries(
    additions.map((addition) => [addition.name, admitServer(cwd, scope, addition)]),
  );
}

/**
 * Adds server entries to one scope's file, all of them or none. Each entry is stored as given,
 * keys this agent has no use for included; every other entry and key of the file is kept.
 * Refused for a name that is not allowed or already there, an entry that does not validate,
 * a server the policy forbids, or a file that cannot be parsed. Never grants project approval.
 */
export function addMcpEntries(
  cwd: string,
  scope: WritableMcpScope,
  additions: McpEntryAddition[],
): { path: string; configs: Record<string, McpServerConfig> } {
  const configs = admitMcpEntries(cwd, scope, additions);
  const entries = Object.fromEntries(additions.map(({ name, entry }) => [name, entry]));
  return { path: writeEntries(cwd, scope, entries), configs };
}

/** Adds one server with its normalized definition. Never grants project approval. */
export function addMcpServer(
  cwd: string,
  input: { name: string; config: unknown; scope: WritableMcpScope },
): { path: string; config: McpServerConfig } {
  const config = admitServer(cwd, input.scope, { name: input.name, entry: input.config });
  return { path: writeEntries(cwd, input.scope, { [input.name]: config }), config };
}

export function removeMcpServer(
  cwd: string,
  input: { name: string; scope: WritableMcpScope },
): string[] {
  const matches = removalPaths(cwd, input.scope).filter((path) => {
    const raw = readConfigForWrite(path);
    return isRecord(raw.mcpServers) && Object.hasOwn(raw.mcpServers, input.name);
  });
  const paths = input.scope === "project" ? matches.slice(0, 1) : matches;
  if (paths.length === 0) {
    throw new Error(
      `No MCP server named "${input.name}" in ${input.scope === "project" ? ".mcp.json" : `${input.scope} scope`}`,
    );
  }
  for (const path of paths) {
    mutateMcpFile(cwd, input.scope, path, (raw) => {
      if (isRecord(raw.mcpServers)) delete raw.mcpServers[input.name];
    });
  }
  return paths;
}

/** Removes one definition from the one file that holds it, keeping everything else there. */
export function removeMcpEntry(
  cwd: string,
  input: { name: string; scope: WritableMcpScope; path: string },
): void {
  if (!removalPaths(cwd, input.scope).includes(input.path)) {
    throw new McpConfigRefusal(
      "conflict",
      `No MCP server named "${input.name}" in ${input.scope === "project" ? ".mcp.json" : `${input.scope} scope`}`,
      input.name,
    );
  }
  mutateMcpFile(cwd, input.scope, input.path, (raw) => {
    if (isRecord(raw.mcpServers)) delete raw.mcpServers[input.name];
  });
}

/** The definition `replaceMcpEntry` would store, refused for the same reasons, without writing. */
export function admitMcpReplacement(cwd: string, replacement: McpEntryAddition): McpServerConfig {
  return admitDefinition(cwd, replacement);
}

/**
 * Replaces one definition in the one file that holds it with `entry`, stored as given; every
 * other entry and key of the file is kept. Refused for an entry that does not validate, a server
 * the policy forbids, a definition no longer there, or a file that cannot be parsed.
 */
export function replaceMcpEntry(
  cwd: string,
  input: { name: string; scope: WritableMcpScope; path: string; entry: unknown },
): McpServerConfig {
  const config = admitDefinition(cwd, input);
  const gone = new McpConfigRefusal(
    "conflict",
    `No MCP server named "${input.name}" in ${input.scope === "project" ? ".mcp.json" : `${input.scope} scope`}`,
    input.name,
  );
  if (!removalPaths(cwd, input.scope).includes(input.path)) throw gone;
  mutateMcpFile(cwd, input.scope, input.path, (raw) => {
    if (!isRecord(raw.mcpServers) || !Object.hasOwn(raw.mcpServers, input.name)) throw gone;
    raw.mcpServers = { ...raw.mcpServers, [input.name]: input.entry };
  });
  return config;
}

/** The address a server signs in at, when it is one that signs in. */
function signInEndpoint(config: McpServerConfig): string | undefined {
  const expanded = expandServerEnvironment(config);
  return expanded.type === "http" || expanded.type === "sse" ? expanded.url : undefined;
}

/**
 * Forgets the stored sign-ins of removed definitions of `name` whose address no definition the
 * directory still holds signs in at.
 */
export async function forgetOrphanedSignIns(
  cwd: string,
  name: string,
  removed: readonly McpServerConfig[],
): Promise<void> {
  const surviving = readMcpDefinitions(cwd).definitions.flatMap((definition) => {
    const endpoint =
      definition.name === name && definition.config && signInEndpoint(definition.config);
    return endpoint ? [endpoint] : [];
  });
  for (const config of removed) {
    const endpoint = signInEndpoint(config);
    if (endpoint && !surviving.some((candidate) => sameOAuthEndpoint(candidate, endpoint)))
      await clearOAuthRecord(name, endpoint);
  }
}

function mutateMcpFile(
  cwd: string,
  scope: WritableMcpScope,
  path: string,
  mutate: (raw: Record<string, unknown>) => void,
): void {
  if (scope === "local") {
    writeProjectSettings(cwd, "local", (raw) => {
      const next = { ...raw };
      mutate(next);
      Object.assign(raw, next);
    });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  withFileLockSync(path, () => {
    const raw = readConfigForWrite(path);
    mutate(raw);
    markInternalWrite(path);
    atomicWriteFileSync(path, `${JSON.stringify(raw, null, 2)}\n`);
  });
}

function projectMcpJsonChain(cwd: string): string[] {
  const out: string[] = [];
  let dir = isAbsolute(cwd) ? cwd : resolve(cwd);
  const seen = new Set<string>();
  while (!seen.has(dir)) {
    seen.add(dir);
    const candidate = join(dir, ".mcp.json");
    if (existsSync(candidate)) out.unshift(candidate);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/** One server definition as a file holds it, whether or not it validates. */
export interface StoredMcpDefinition {
  name: string;
  scope: WritableMcpScope;
  path: string;
  /** The entry exactly as the file holds it. */
  raw: unknown;
  /** The validated definition; null when the entry is refused, with `problem` saying why. */
  config: McpServerConfig | null;
  problem?: string;
}

export interface McpDefinitionScan {
  /** Lowest precedence first: user files, then project files from the outermost in, then local. */
  definitions: StoredMcpDefinition[];
  /** Files that exist but are not valid JSON, so none of their servers load. */
  unreadable: { scope: WritableMcpScope; path: string }[];
}

type ScannedFile = { servers: Record<string, unknown> } | "missing" | "unreadable";

/** The `mcpServers` a file holds; every file that defines servers keeps them under that key. */
function scanFile(path: string): ScannedFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "missing";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "unreadable";
  }
  return { servers: isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : {} };
}

/**
 * Every server definition the files a directory resolves from hold, one per file and name,
 * read without connecting anything. Without a directory, the user's own files only.
 */
export function readMcpDefinitions(directory?: string): McpDefinitionScan {
  const scan: McpDefinitionScan = { definitions: [], unreadable: [] };
  const files = userMcpJsonChain().map((path) => ({ scope: "user" as WritableMcpScope, path }));
  if (directory !== undefined) {
    for (const path of projectMcpJsonChain(directory)) files.push({ scope: "project", path });
    files.push({ scope: "local", path: projectSettingsPath(directory, "local") });
  }
  for (const { scope, path } of files) {
    const file = scanFile(path);
    if (file === "missing") continue;
    if (file === "unreadable") {
      scan.unreadable.push({ scope, path });
      continue;
    }
    for (const [name, raw] of Object.entries(file.servers)) {
      try {
        scan.definitions.push({ name, scope, path, raw, config: validateMcpServerConfig(raw) });
      } catch (error) {
        const problem = error instanceof Error ? error.message : "Invalid configuration";
        scan.definitions.push({ name, scope, path, raw, config: null, problem });
      }
    }
  }
  return scan;
}

/** One entry per file, in precedence order; an entry that does not validate is skipped with a line on stderr. */
export async function loadMcpConfigChain(cwd: string): Promise<LoadedMcpConfig[]> {
  const files = new Map<string, LoadedMcpConfig>();
  for (const { name, scope, path, config } of readMcpDefinitions(cwd).definitions) {
    if (config === null) {
      process.stderr.write(`mcp: server "${name}" has an invalid configuration — skipped\n`);
      continue;
    }
    let file = files.get(path);
    if (!file) {
      file = { config: { mcpServers: Object.create(null) }, sources: Object.create(null) };
      files.set(path, file);
    }
    file.config.mcpServers[name] = config;
    file.sources[name] = { scope, path };
  }
  return [...files.values()];
}

export function mergeChildWins(chain: LoadedMcpConfig[]): LoadedMcpConfig {
  const merged: McpJsonConfig = { mcpServers: Object.create(null) };
  const sources: Record<string, McpConfigSource> = Object.create(null);
  for (const entry of chain) {
    for (const [name, server] of Object.entries(entry.config.mcpServers)) {
      merged.mcpServers[name] = server;
      const src = entry.sources[name];
      if (src) sources[name] = src;
    }
  }
  return { config: merged, sources };
}

/**
 * Whether a project definition gives way to a definition of the same name met
 * before it: one from this folder's `.mcp.json` that nobody approved never takes
 * the name from a server the person set up themselves.
 */
export function projectDefinitionYields(status: ProjectMcpServerStatus | undefined): boolean {
  return status !== "approved";
}

/** The chain merged child-wins, except that an unapproved project server never displaces another. */
async function mergeChainForSession(
  cwd: string,
  chain: LoadedMcpConfig[],
): Promise<LoadedMcpConfig> {
  const projectNames = chain.flatMap((entry) =>
    Object.keys(entry.config.mcpServers).filter((name) => entry.sources[name]?.scope === "project"),
  );
  const statuses = await loadProjectMcpServerStatuses(cwd, projectNames);
  return mergeChildWins(
    chain.map((entry) => {
      const kept: LoadedMcpConfig = {
        config: { mcpServers: Object.create(null) },
        sources: Object.create(null),
      };
      for (const [name, server] of Object.entries(entry.config.mcpServers)) {
        const source = entry.sources[name];
        const yields = source?.scope === "project" && projectDefinitionYields(statuses.get(name));
        if (yields && definedBefore(chain, entry, name)) continue;
        kept.config.mcpServers[name] = server;
        if (source) kept.sources[name] = source;
      }
      return kept;
    }),
  );
}

function definedBefore(chain: LoadedMcpConfig[], entry: LoadedMcpConfig, name: string): boolean {
  return chain.slice(0, chain.indexOf(entry)).some((earlier) => name in earlier.config.mcpServers);
}

export async function loadEffectiveMcpConfigWithSources(cwd: string): Promise<LoadedMcpConfig> {
  const chain = await loadMcpConfigChain(cwd);
  const merged = await mergeChainForSession(cwd, chain);
  for (const [name, server] of Object.entries(pluginMcpServersProvider())) {
    if (!merged.config.mcpServers[name]) {
      merged.config.mcpServers[name] = server;
      merged.sources[name] = { scope: "dynamic" };
    }
  }
  // --mcp-config flag servers override file/plugin entries, matching the
  // connection path (see the manager's flag fold-in).
  for (const [name, server] of Object.entries(loadFlagMcpServers(cwd))) {
    merged.config.mcpServers[name] = server;
    merged.sources[name] = { scope: "dynamic" };
  }
  return merged;
}

export function serverConfigLocation(cwd: string, source?: McpConfigSource): string {
  if (!source) return "Dynamically configured";
  switch (source.scope) {
    case "user":
      return source.path ?? mcpConfigPath(cwd, "user");
    case "project":
      return source.path ?? join(cwd, ".mcp.json");
    case "local":
      return source.path ?? projectSettingsPath(cwd, "local");
    case "dynamic":
      return "Dynamically configured";
  }
}

function parseFlagMcpConfigEntry(raw: string, cwd: string): Record<string, McpServerConfig> {
  const trimmed = raw.trim();
  const text = trimmed.startsWith("{") ? raw : readFileSync(resolve(cwd, trimmed), "utf8");
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) {
    throw new Error("expected object with mcpServers object");
  }
  const servers: Record<string, McpServerConfig> = Object.create(null);
  for (const [name, server] of Object.entries(parsed.mcpServers)) {
    const config = parseServer(name, server);
    if (config === null) throw new Error(`invalid server "${name}"`);
    servers[name] = config;
  }
  return servers;
}

// Servers supplied inline or by file via the --mcp-config flag, surfaced by the
// arg parser as OTHERSIDE_CLI_MCP_CONFIGS. They carry local-scope semantics —
// trust-exempt — and are honored on both the print and interactive paths. A
// malformed entry throws so callers can surface or isolate the failure.
export function loadFlagMcpServers(cwd: string): Record<string, McpServerConfig> {
  const raw = process.env.OTHERSIDE_CLI_MCP_CONFIGS;
  if (!raw) return {};
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!Array.isArray(entries)) return {};
  const servers: Record<string, McpServerConfig> = Object.create(null);
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    Object.assign(servers, parseFlagMcpConfigEntry(entry, cwd));
  }
  return servers;
}

export async function loadEnabledMcpConfig(cwd: string): Promise<McpJsonConfig> {
  const mcpServers: Record<string, McpServerConfig> = Object.create(null);
  for (const server of await loadMcpServerStates(cwd)) {
    if (!server.enabled || !server.permitted) continue;
    if (server.source.scope === "project" && server.projectStatus !== "approved") continue;
    mcpServers[server.name] = server.runtimeConfig;
  }
  return { mcpServers };
}

export interface ConfiguredMcpServer {
  name: string;
  config: McpServerConfig;
  runtimeConfig: McpServerConfig;
  source: McpConfigSource;
  projectStatus?: import("./project-trust.ts").ProjectMcpServerStatus;
  enabled: boolean;
  permitted: boolean;
}

export async function loadMcpServerStates(cwd: string): Promise<ConfiguredMcpServer[]> {
  const loaded = await loadEffectiveMcpConfigWithSources(cwd);
  const disabled = await loadDisabledMcpServers(cwd);
  const projectNames = Object.keys(loaded.config.mcpServers).filter(
    (name) => loaded.sources[name]?.scope === "project",
  );
  const statuses = await loadProjectMcpServerStatuses(cwd, projectNames);
  return Object.entries(loaded.config.mcpServers).map(([name, config]) => {
    const runtimeConfig = expandServerEnvironment(config);
    return {
      name,
      config,
      runtimeConfig,
      source: loaded.sources[name] ?? { scope: "dynamic" },
      ...(statuses.has(name) ? { projectStatus: statuses.get(name)! } : {}),
      enabled: !disabled.has(name),
      permitted: isMcpServerPermittedByPolicy(cwd, name, runtimeConfig),
    };
  });
}

/**
 * The servers this folder's `.mcp.json` files declare that wait for the person's
 * answer, each named once, in the order the files list them.
 */
export async function pendingProjectMcpServers(cwd: string): Promise<string[]> {
  const names = [
    ...new Set(
      readMcpDefinitions(cwd)
        .definitions.filter((definition) => definition.scope === "project" && definition.config)
        .map((definition) => definition.name),
    ),
  ];
  const statuses = await loadProjectMcpServerStatuses(cwd, names);
  return names.filter((name) => statuses.get(name) === "pending");
}

export async function hasProjectMcpServers(cwd: string): Promise<boolean> {
  const loaded = await loadEffectiveMcpConfigWithSources(cwd);
  return Object.values(loaded.sources).some((source) => source.scope === "project");
}
