import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hasFrontmatterFence, parseFrontmatter } from "@/engine/agents/frontmatter.ts";
import { normalizeHooksConfig } from "@/kernel/config/config.ts";
import { folderOwnSettingsFiles, isPathTrusted } from "@/kernel/config/project-trust.ts";
import { projectSettingsPath, readScopeRaw } from "@/kernel/config/scope.ts";
import { HOOK_EVENT_VALUES, type HookEvent } from "@/kernel/hooks/events.ts";
import type { HookEntry } from "@/kernel/std/types/hook-entry.ts";
import { parsePermissionMode } from "@/kernel/std/types/permission-mode.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** What a hook runs: a shell command, a prompt, or an address it calls. */
export type HeldHookAction =
  | { type: "command"; command: string }
  | { type: "prompt"; prompt: string }
  | { type: "agent"; prompt: string }
  | { type: "http"; url: string };

export type AgentFileField = "permissionMode" | "hooks" | "mcpServers";

export type ServerApprovalKey =
  | "enabledMcpjsonServers"
  | "enableAllProjectMcpServers"
  | "mcpTrustAccepted";

/** One thing a folder's own files carry that waits for the folder to be trusted; `path` is the file it is written in. */
export type HeldItem =
  | ({ kind: "hook"; path: string; event: HookEvent; matcher: string } & HeldHookAction)
  | { kind: "allow_rule"; path: string; rule: string }
  | { kind: "extra_folder"; path: string; folder: string }
  | { kind: "plugin_enabled"; path: string; plugin: string }
  | { kind: "agent"; path: string; name: string; sets: AgentFileField[] }
  | { kind: "server_approval"; path: string; key: ServerApprovalKey; server?: string };

export interface FolderTrustReview {
  folder: string;
  trusted: boolean;
  items: HeldItem[];
  /** sha256 hex over `items`; a change to anything listed changes it. */
  digest: string;
}

/**
 * What `folder`'s own files carry that waits for trust, whether or not the
 * folder is trusted yet: its project settings file, its local settings file
 * when git tracks it, and its agent files. Reads only; nothing is applied.
 */
export function reviewFolderTrust(folder: string): FolderTrustReview {
  const settingsItems = folderOwnSettingsFiles(folder).flatMap((file) => {
    const path = projectSettingsPath(folder, file);
    return settingsFileItems(path, readScopeRaw(path));
  });
  const items = [...settingsItems, ...agentFileItems(join(folder, ".otherside", "agents"))];
  return { folder, trusted: isPathTrusted(folder), items, digest: digestOf(items) };
}

function settingsFileItems(path: string, raw: Record<string, unknown>): HeldItem[] {
  const permissions = isRecord(raw.permissions) ? raw.permissions : {};
  return [
    ...hookItems(path, raw.hooks),
    ...strings(permissions.allow).map((rule): HeldItem => ({ kind: "allow_rule", path, rule })),
    ...strings(permissions.additionalDirectories).map(
      (folder): HeldItem => ({ kind: "extra_folder", path, folder }),
    ),
    ...Object.entries(isRecord(raw.enabledPlugins) ? raw.enabledPlugins : {})
      .filter(([, enabled]) => enabled === true)
      .map(([plugin]): HeldItem => ({ kind: "plugin_enabled", path, plugin })),
    ...serverApprovalItems(path, raw),
  ];
}

function hookItems(path: string, value: unknown): HeldItem[] {
  const hooks = normalizeHooksConfig(value) ?? {};
  return HOOK_EVENT_VALUES.flatMap((event) =>
    (hooks[event] ?? []).map(
      (entry): HeldItem => ({
        kind: "hook",
        path,
        event,
        matcher: entry.matcher,
        ...hookAction(entry),
      }),
    ),
  );
}

function hookAction(entry: HookEntry): HeldHookAction {
  if (entry.type === "prompt") return { type: "prompt", prompt: entry.prompt };
  if (entry.type === "agent") return { type: "agent", prompt: entry.prompt };
  if (entry.type === "http") return { type: "http", url: entry.url };
  return { type: "command", command: entry.command };
}

function serverApprovalItems(path: string, raw: Record<string, unknown>): HeldItem[] {
  const items: HeldItem[] = strings(raw.enabledMcpjsonServers).map((server) => ({
    kind: "server_approval",
    path,
    key: "enabledMcpjsonServers",
    server,
  }));
  for (const key of ["enableAllProjectMcpServers", "mcpTrustAccepted"] as const) {
    if (raw[key] === true) items.push({ kind: "server_approval", path, key });
  }
  return items;
}

function agentFileItems(dir: string): HeldItem[] {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((entry) => entry.endsWith(".md"));
  } catch {
    return [];
  }
  return entries.sort().flatMap((entry): HeldItem[] => {
    const path = join(dir, entry);
    let parsed: ReturnType<typeof parseFrontmatter>;
    try {
      const src = readFileSync(path, "utf8");
      if (!hasFrontmatterFence(src)) return [];
      parsed = parseFrontmatter(src);
    } catch {
      return [];
    }
    const sets: AgentFileField[] = [];
    if (parsePermissionMode(parsed.fields.permissionMode?.trim()) !== undefined) {
      sets.push("permissionMode");
    }
    if (parsed.hooks !== null && Object.keys(parsed.hooks).length > 0) sets.push("hooks");
    if (parsed.mcpServers !== null && parsed.mcpServers.length > 0) sets.push("mcpServers");
    if (sets.length === 0) return [];
    const name = parsed.fields.name ?? entry.replace(/\.md$/, "");
    return [{ kind: "agent", path, name, sets }];
  });
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function digestOf(items: readonly HeldItem[]): string {
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}
