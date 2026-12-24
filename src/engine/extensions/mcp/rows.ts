import type { ExtAction, ExtList, ExtNotice, ExtRow } from "@/engine/extensions/types.ts";
import { maskMcpConfig } from "@/kernel/mcp/display.ts";
import { isExpired, loadOAuthToken } from "@/kernel/mcp/oauth/token-store.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { displayMcpServerName } from "@/kernel/mcp/protocol/wire-name.ts";
import type { McpCheckBook, McpCheckRecord } from "./checks.ts";
import { mcpScopeDeclaration } from "./declaration.ts";
import { type McpServerEntry, type McpServerInventory, opaqueId } from "./servers.ts";
import { signsInWithOAuth } from "./sign-in.ts";

/** Where a row stands, in the order it is decided: the first that applies. */
export type McpCondition =
  | "invalid"
  | "blocked"
  | "overridden"
  | "pending"
  | "rejected"
  | "disabled"
  | "busy"
  | "needs-auth"
  | "failed"
  | "tools-failed"
  | "no-tools"
  | "connected"
  | "unchecked";

export interface McpRowContext {
  directory?: string;
  checks: McpCheckBook;
  /** Whether an operation of this connection is working on the row now. */
  busy(rowId: string): boolean;
}

const GROUPS = [
  { id: "project", label: "Project servers" },
  { id: "local", label: "Local servers" },
  { id: "user", label: "User servers" },
  { id: "plugin", label: "From plugins" },
] as const;

const ACTIONS = {
  approve: { id: "approve", label: "Use this server", effect: "execute", tone: "primary" },
  reject: { id: "reject", label: "Don't use this server", effect: "change" },
  enable: { id: "enable", label: "Enable", effect: "execute", tone: "primary" },
  disable: { id: "disable", label: "Disable", effect: "change" },
  check: { id: "check", label: "Check connection", effect: "change" },
  signIn: { id: "sign_in", label: "Sign in", effect: "execute", tone: "primary" },
  signOut: { id: "sign_out", label: "Sign out", effect: "change", tone: "danger" },
  edit: { id: "edit", label: "Edit…", effect: "execute" },
  remove: { id: "remove", label: "Remove…", effect: "change", tone: "danger" },
  openFile: { id: "open_file", label: "Show in file", effect: "none" },
  add: { id: "add", label: "Add server…", effect: "execute", tone: "primary" },
  addJson: { id: "add_json", label: "Paste configuration…", effect: "execute" },
  addCommand: { id: "add_command", label: "Paste a command…", effect: "execute" },
  checkAll: { id: "check_all", label: "Check all", effect: "change" },
  resetApprovals: {
    id: "reset_approvals",
    label: "Reset this project's approvals…",
    effect: "change",
  },
} as const satisfies Record<string, ExtAction>;

export const MCP_ROW_ACTIONS = ACTIONS;

export function mcpSourceLabel(entry: McpServerEntry): string {
  if (entry.scope === "plugin") return `Plugin: ${entry.pluginName}`;
  if (entry.scope === "project") return "Project (.mcp.json)";
  return mcpScopeDeclaration(entry.scope).label;
}

export function mcpCondition(entry: McpServerEntry, context: McpRowContext): McpCondition {
  if (entry.config === null || entry.runtime === null) return "invalid";
  if (!entry.permitted) return "blocked";
  if (entry.overriddenBy || entry.heldBy) return "overridden";
  if (entry.projectStatus === "pending") return "pending";
  if (entry.projectStatus === "rejected") return "rejected";
  if (entry.disabledIn.length > 0) return "disabled";
  if (context.busy(entry.id)) return "busy";
  const last = context.checks.last(entry.id, entry.runtime);
  if (!last) return "unchecked";
  if (last.result.kind === "needs-auth") return "needs-auth";
  if (last.result.kind === "failed") return "failed";
  if (last.result.toolsError) return "tools-failed";
  return last.result.tools.length === 0 ? "no-tools" : "connected";
}

function checkedAt(at: Date): string {
  return at.toTimeString().slice(0, 5);
}

function rowState(
  entry: McpServerEntry,
  condition: McpCondition,
  last: McpCheckRecord | undefined,
): ExtRow["state"] {
  const message = last && last.result.kind !== "connected" ? last.result.message : undefined;
  switch (condition) {
    case "invalid":
      return { tone: "error", label: "Invalid definition", detail: entry.problem ?? "" };
    case "blocked":
      return {
        tone: "blocked",
        label: "Blocked by policy",
        detail: "Your organization does not allow this server.",
      };
    case "overridden":
      return {
        tone: "off",
        label: "Overridden",
        detail: entry.heldBy
          ? `Overridden by ${entry.heldBy.plugin} from ${entry.heldBy.marketplace}.`
          : `The ${mcpScopeDeclaration(entry.overriddenBy!).label} server with the same name is used instead.`,
      };
    case "pending":
      return {
        tone: "attention",
        label: "Waiting for your approval",
        detail: "This repository asks to run this server.",
      };
    case "rejected":
      return { tone: "off", label: "Rejected" };
    case "disabled":
      return { tone: "off", label: "Disabled" };
    case "busy":
      return { tone: "busy", label: "Connecting…" };
    case "needs-auth":
      return { tone: "attention", label: "Needs sign-in", ...(message ? { detail: message } : {}) };
    case "failed":
      return { tone: "error", label: "Failed", ...(message ? { detail: message } : {}) };
    case "tools-failed":
      return {
        tone: "attention",
        label: "Connected, tools could not be listed",
        detail:
          last?.result.kind === "connected" && last.result.toolsError ? last.result.toolsError : "",
      };
    case "no-tools":
      return { tone: "attention", label: "Connected, no tools" };
    case "connected":
      return { tone: "ok", label: "Connected", detail: `Checked ${checkedAt(last!.at)}.` };
    case "unchecked":
      return {
        tone: "off",
        label: "Not checked",
        detail: "Checked when a conversation starts, or with Check connection.",
      };
  }
}

/** Where the disabled record sits, when it is one `enable` cannot undo from the local file. */
export function enableBlockedBy(entry: McpServerEntry): string | undefined {
  return entry.disabledIn.find((record) => record.scope !== "local")?.path;
}

const CONNECTION_CONDITIONS: ReadonlySet<McpCondition> = new Set([
  "needs-auth",
  "failed",
  "tools-failed",
  "no-tools",
  "connected",
  "unchecked",
]);

/** The actions a row offers in its condition, most likely first. */
export function mcpRowActions(
  entry: McpServerEntry,
  condition: McpCondition,
  directory: string | undefined,
): ExtAction[] {
  // A plugin's server another plugin holds back has no file of its own and never runs.
  if (entry.heldBy) return [];
  const actions: ExtAction[] = [];
  const editable = entry.scope !== "plugin";
  // Approvals and the disabled list are recorded in a directory's local file.
  const local = directory !== undefined;
  if (condition !== "blocked") {
    if (local && editable && (condition === "pending" || condition === "rejected"))
      actions.push(ACTIONS.approve);
    if (local && editable && condition === "pending") actions.push(ACTIONS.reject);
    if (local && condition === "disabled") {
      const file = enableBlockedBy(entry);
      actions.push(
        file
          ? { ...ACTIONS.enable, disabled: `Disabled in ${file}. Remove it there.` }
          : ACTIONS.enable,
      );
    }
    if (CONNECTION_CONDITIONS.has(condition) && signsInWithOAuth(entry.runtime))
      actions.push(
        hasStoredSignIn(entry) ? { ...ACTIONS.signIn, label: "Sign in again" } : ACTIONS.signIn,
      );
    if (CONNECTION_CONDITIONS.has(condition)) actions.push(ACTIONS.check);
    if (local && (condition === "busy" || CONNECTION_CONDITIONS.has(condition)))
      actions.push(ACTIONS.disable);
    if (hasStoredSignIn(entry)) actions.push(ACTIONS.signOut);
    if (editable && condition !== "invalid" && entry.config?.type !== "ws")
      actions.push(ACTIONS.edit);
    if (editable) actions.push(ACTIONS.remove);
  }
  if (entry.path) actions.push(ACTIONS.openFile);
  return actions;
}

export function commandLine(config: McpServerConfig): string {
  const masked = maskMcpConfig(config);
  if (masked.type !== "stdio") return masked.url;
  return [masked.command, ...masked.args].join(" ");
}

export function hasStoredSignIn(entry: McpServerEntry): boolean {
  const runtime = entry.runtime;
  if (!runtime || (runtime.type !== "http" && runtime.type !== "sse")) return false;
  const token = loadOAuthToken(entry.name, runtime.url);
  return token !== null && !isExpired(token);
}

export function mcpRow(entry: McpServerEntry, context: McpRowContext): ExtRow {
  const condition = mcpCondition(entry, context);
  const last = entry.runtime ? context.checks.last(entry.id, entry.runtime) : undefined;
  const tags: string[] = [];
  if (entry.config) tags.push(entry.config.type);
  if (last?.result.kind === "connected" && !last.result.toolsError) {
    const count = last.result.tools.length;
    tags.push(`${count} tool${count === 1 ? "" : "s"}`);
  }
  if (hasStoredSignIn(entry)) tags.push("signed in");
  return {
    id: entry.id,
    kind: "mcp_server",
    title: displayMcpServerName(entry.name),
    ...(entry.config ? { description: commandLine(entry.config) } : {}),
    group: entry.scope,
    source: {
      scope: entry.scope,
      label: mcpSourceLabel(entry),
      ...(entry.path ? { location: entry.path } : {}),
    },
    state: rowState(entry, condition, last),
    tags,
    actions: mcpRowActions(entry, condition, context.directory),
    hasDetail: true,
  };
}

/** "alpha from this folder's .mcp.json is waiting…", naming every server it is about. */
function pendingSentence(names: readonly string[]): string {
  const listed =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const verb = names.length === 1 ? "is" : "are";
  return `${listed} from this folder's .mcp.json ${verb} waiting for your approval.`;
}

function countSentence(count: number, one: string, many: string): string {
  return count === 1 ? one : many.replace("N", String(count));
}

export function unreadableFileAction(path: string): ExtAction {
  return { ...ACTIONS.openFile, id: `open_file:${opaqueId("file", path)}` };
}

function notices(inventory: McpServerInventory, context: McpRowContext): ExtNotice[] {
  const out: ExtNotice[] = [];
  const conditions = inventory.entries.map((entry) => mcpCondition(entry, context));
  const pending = inventory.entries.filter((_, index) => conditions[index] === "pending");
  if (pending.length > 0)
    out.push({
      tone: "attention",
      text: pendingSentence(pending.map((entry) => displayMcpServerName(entry.name))),
      rows: pending.map((entry) => entry.id),
    });
  const invalid = conditions.filter((condition) => condition === "invalid").length;
  if (invalid > 0)
    out.push({
      tone: "error",
      text: countSentence(
        invalid,
        "1 server has a definition that could not be read.",
        "N servers have a definition that could not be read.",
      ),
    });
  for (const { path } of inventory.unreadable)
    out.push({
      tone: "error",
      text: `${path} is not valid JSON, so its servers are not loaded.`,
      action: unreadableFileAction(path),
    });
  return out;
}

export function mcpList(inventory: McpServerInventory, context: McpRowContext): ExtList {
  const rows = inventory.entries.map((entry) => mcpRow(entry, context));
  const groups = GROUPS.filter((group) => rows.some((row) => row.group === group.id));
  const ordered = groups.flatMap((group) =>
    rows
      .filter((row) => row.group === group.id)
      .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id)),
  );
  const actions: ExtAction[] = [ACTIONS.add, ACTIONS.addJson, ACTIONS.addCommand];
  if (rows.length > 0) actions.push(ACTIONS.checkAll);
  if (inventory.directory !== undefined) actions.push(ACTIONS.resetApprovals);
  return {
    groups: groups.map(({ id, label }) => ({ id, label })),
    rows: ordered,
    actions,
    notices: notices(inventory, context),
    ...(rows.length === 0
      ? {
          empty: {
            title: "No MCP servers configured",
            text: "Add a server to give the agent extra tools.",
          },
        }
      : {}),
  };
}
