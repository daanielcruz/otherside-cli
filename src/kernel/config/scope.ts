import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { markInternalWrite } from "@/kernel/config/internal-writes.ts";
import type { HookEvent } from "@/kernel/hooks/events.ts";
import type { SettingsPermissionsBlock } from "@/kernel/permissions/types.ts";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import type { HookEntry } from "@/kernel/std/types/hook-entry.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

// SoT: scope precedence IS the scope enumeration; SettingScope derives from it.
export const SCOPE_PRECEDENCE = ["user", "project", "local", "session", "policy"] as const;

export type SettingScope = (typeof SCOPE_PRECEDENCE)[number];

export interface ProjectSettingsFile {
  enabledPlugins?: Record<string, boolean>;
  disabledMcpServers?: string[];
  disabledMcpjsonServers?: string[];
  enabledMcpjsonServers?: string[];
  enableAllProjectMcpServers?: boolean;
  mcpTrustAccepted?: boolean;
  permissions?: SettingsPermissionsBlock;
  /** Project-scope hook definitions; appended after the user-scope ones. */
  hooks?: Partial<Record<HookEvent, HookEntry[]>>;
  /**
   * MCP servers configured in the current project's local (untracked) scope —
   * i.e. personal to this checkout, not shared via .mcp.json. Raw/unvalidated;
   * parsed by kernel/mcp/config.ts. Granted the highest
   * manual-scope precedence and is exempt from project trust prompting.
   */
  mcpServers?: Record<string, unknown>;
}

const PROJECT_SETTINGS_DIR = ".otherside";
const PROJECT_SETTINGS_NAME = "settings.json";
const LOCAL_SETTINGS_NAME = "settings.local.json";

export function projectSettingsPath(cwd: string, kind: "local" | "project"): string {
  const name = kind === "local" ? LOCAL_SETTINGS_NAME : PROJECT_SETTINGS_NAME;
  return join(cwd, PROJECT_SETTINGS_DIR, name);
}

export function userSettingsPath(): string {
  return join(configRoot(), "settings.json");
}

function readJsonOrEmpty(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readProjectSettings(cwd: string, kind: "local" | "project"): ProjectSettingsFile {
  return readJsonOrEmpty(projectSettingsPath(cwd, kind)) as ProjectSettingsFile;
}

export function readScopeRaw(path: string): Record<string, unknown> {
  return readJsonOrEmpty(path);
}

export function writeProjectSettings(
  cwd: string,
  kind: "local" | "project",
  mutator: (file: ProjectSettingsFile) => void,
): void {
  const path = projectSettingsPath(cwd, kind);
  mkdirSync(dirname(path), { recursive: true });
  withFileLockSync(path, () => {
    let current: unknown = {};
    try {
      if (existsSync(path)) current = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new Error(`Cannot modify invalid or unreadable settings file: ${path}`);
    }
    if (!isRecord(current)) throw new Error(`Invalid settings file: ${path} (expected object)`);
    mutator(current);
    atomicWriteProjectSettings(path, `${JSON.stringify(current, null, 2)}\n`);
  });
  ensureLocalGitignore(cwd, kind);
}

function atomicWriteProjectSettings(path: string, data: string): void {
  markInternalWrite(path);
  atomicWriteFileSync(path, data);
}

function ensureLocalGitignore(cwd: string, kind: "local" | "project"): void {
  if (kind === "local") keepLocalSettingsOutOfGit(cwd);
}

/**
 * The local settings file is kept out of every repository by a `.gitignore` inside the
 * settings folder itself: it holds this machine's approvals, which can name the exact
 * commands that ran, and is never meant to be committed. Written whatever the project's
 * own ignore files say, and whether or not the folder is in a repository yet.
 */
export function keepLocalSettingsOutOfGit(cwd: string): void {
  const gitignorePath = join(cwd, PROJECT_SETTINGS_DIR, ".gitignore");
  const entry = LOCAL_SETTINGS_NAME;
  let content = "";
  if (existsSync(gitignorePath)) {
    content = readFileSync(gitignorePath, "utf8");
    const lines = content.split(/\r?\n/);
    if (lines.some((l) => l.trim() === entry)) return;
  }
  const next =
    content.length === 0 || content.endsWith("\n")
      ? `${content}${entry}\n`
      : `${content}\n${entry}\n`;
  atomicWriteFileSync(gitignorePath, next);
}

export type { SettingDescriptor } from "@/kernel/config/setting-descriptor.ts";
