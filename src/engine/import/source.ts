import { homedir } from "node:os";
import { join } from "node:path";
import type { ImportSourceLocation } from "./types.ts";

/** The name a user reads for the store this module imports from. */
export const AGENT_STORE_LABEL = "Claude Code";

/** Ledger value naming this source kind. */
export const AGENT_STORE_KIND = "agent-store";

/** The name a user reads for a ledger's source kind. */
export function sourceLabelFor(kind: string): string {
  return kind === AGENT_STORE_KIND ? AGENT_STORE_LABEL : kind;
}

const STORE_DIR_ENV = "CLAUDE_CONFIG_DIR";
const STORE_DIRNAME = ".claude";
const CONFIG_FILENAME = ".claude.json";
const PROJECT_DIRNAME = ".claude";
const PROJECT_MCP_FILENAME = ".mcp.json";

/** The store's own retention when its settings name none. */
export const STORE_RETENTION_DEFAULT_DAYS = 30;

/** Folder names in the store above this length end in a hash this module cannot reproduce. */
export const STORE_FOLDER_NAME_LIMIT = 200;

/** The agent store on this machine: under its directory variable when set, else in the home folder. */
export function agentStoreLocation(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): ImportSourceLocation {
  const override = env[STORE_DIR_ENV];
  if (override !== undefined && override.length > 0) {
    return { storeRoot: override, configFile: join(override, CONFIG_FILENAME) };
  }
  return { storeRoot: join(home, STORE_DIRNAME), configFile: join(home, CONFIG_FILENAME) };
}

/** The store's folder name for a directory, as far as it can be spelled here. */
export function storeFolderNameFor(directory: string): string {
  return directory.replace(/[^A-Za-z0-9]/g, "-");
}

/** Whether the store would keep this directory's sessions in this folder. */
export function storeFolderMatches(directory: string, folder: string): boolean {
  const spelled = storeFolderNameFor(directory);
  if (spelled.length <= STORE_FOLDER_NAME_LIMIT) return spelled === folder;
  return folder.startsWith(`${spelled.slice(0, STORE_FOLDER_NAME_LIMIT)}-`);
}

/** The settings files the store's client reads inside a project directory. */
export function projectSettingsFiles(directory: string): string[] {
  return [
    join(directory, PROJECT_DIRNAME, "settings.json"),
    join(directory, PROJECT_DIRNAME, "settings.local.json"),
  ];
}

export function projectMcpFile(directory: string): string {
  return join(directory, PROJECT_MCP_FILENAME);
}
