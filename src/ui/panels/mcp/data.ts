import { join } from "node:path";
import {
  isMcpServerPermittedByPolicy,
  loadMcpServerStates,
  type McpConfigSource,
  type McpScope,
  type ProjectMcpServerStatus,
  serverConfigLocation,
} from "@/kernel/mcp/config.ts";
import {
  dropClient,
  inspectServer,
  MCP_DISABLED_INSPECTION,
  MCP_PENDING_INSPECTION,
  type McpServerConfig,
  type McpServerInspection,
} from "@/kernel/mcp/index.ts";
import { type OAuthSignOut, signOutOAuth } from "@/kernel/mcp/oauth/revocation.ts";
import { isExpired, loadOAuthToken } from "@/kernel/mcp/oauth/token-store.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import type { StatusMark } from "@/ui/panels/mcp/rows.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

function hasOAuthToken(serverName: string, config?: McpServerConfig): boolean {
  const expanded = config ? expandServerEnvironment(config) : undefined;
  const token = loadOAuthToken(
    serverName,
    expanded && expanded.type !== "stdio" ? expanded.url : undefined,
  );
  return token !== null && !isExpired(token);
}

/** Holds a live sign-in of its own, as opposed to authorization configured on the server. */
export function hasStoredSignIn(server: McpServerRow): boolean {
  return hasOAuthToken(server.name, server.config);
}

/**
 * How the server is authorized. A stored sign-in, or a server serving tools through
 * headers its configuration supplies, is authenticated; one serving tools with neither
 * simply has nobody signed in; any other has not authenticated.
 */
export type ServerAuthState = "authenticated" | "not-signed-in" | "not-authenticated";

export function serverAuthState(server: McpServerRow): ServerAuthState {
  if (hasStoredSignIn(server)) return "authenticated";
  const serving = server.inspection.status === "connected" && server.inspection.tools.length > 0;
  if (!serving) return "not-authenticated";
  return hasConfiguredHeaders(server.config) ? "authenticated" : "not-signed-in";
}

/**
 * Signs the server out — on its authorization server too, where that is offered — then
 * forgets the stored sign-in and drops the live connection. Says where it took effect.
 */
export async function clearServerAuthentication(server: McpServerRow): Promise<OAuthSignOut> {
  const config = expandServerEnvironment(server.config);
  const outcome = config.type === "stdio" ? "local" : await signOutOAuth(server.name, config.url);
  await dropClient(server.name, server.config);
  return outcome;
}

export interface McpServerRow {
  name: string;
  config: McpServerConfig;
  source?: McpConfigSource;
  projectStatus?: ProjectMcpServerStatus;
  enabled: boolean;
  inspection: McpServerInspection;
}
export interface McpGroup {
  key: string;
  label: string;
  path?: string;
  rows: McpServerRow[];
}

export interface McpMenuOption {
  id:
    | "tools"
    | "reconnect"
    | "toggle"
    | "authenticate"
    | "reauthenticate"
    | "clearAuth"
    | "trust"
    | "trustAll"
    | "reject";
  label: string;
}

/** Actions that discard working credentials; the menu never opens with one focused. */
const CREDENTIAL_DISCARDING_OPTIONS: ReadonlySet<McpMenuOption["id"]> = new Set([
  "reauthenticate",
  "clearAuth",
]);

export const TOOL_PAGE_SIZE = 5;

export const UNTRUSTED_INSPECTION: McpServerInspection = {
  status: "untrusted",
  statusText: "⚠ untrusted",
  tools: [],
  error: null,
};

export async function resolveInspection(
  name: string,
  config: McpServerConfig,
  enabled: boolean,
  blockedByTrust: boolean,
): Promise<McpServerInspection> {
  if (blockedByTrust) return UNTRUSTED_INSPECTION;
  if (!enabled || !isMcpServerPermittedByPolicy(process.cwd(), name, config))
    return MCP_DISABLED_INSPECTION;
  return inspectServer(name, config);
}

export async function loadMcpRows(
  onInspection?: (name: string, inspection: McpServerInspection) => void,
): Promise<McpServerRow[]> {
  const cwd = process.cwd();
  const entries = (await loadMcpServerStates(cwd)).sort((a, b) => a.name.localeCompare(b.name));
  // Untrusted/disabled statuses resolve synchronously; enabled servers paint
  // immediately as pending and stream their real inspection via onInspection.
  const rows = entries.map((entry): McpServerRow => {
    const { name, config, source, projectStatus } = entry;
    const enabled = entry.enabled && entry.permitted;
    const blockedByTrust = source?.scope === "project" && projectStatus !== "approved";
    const inspection = blockedByTrust
      ? UNTRUSTED_INSPECTION
      : enabled
        ? MCP_PENDING_INSPECTION
        : MCP_DISABLED_INSPECTION;
    return {
      name,
      config,
      ...(source ? { source } : {}),
      ...(projectStatus ? { projectStatus } : {}),
      enabled,
      inspection,
    };
  });
  void Promise.all(
    rows.map(async (row, index) => {
      if (row.inspection.status !== "pending") return;
      const inspection = await inspectServer(row.name, entries[index]!.runtimeConfig);
      onInspection?.(row.name, inspection);
    }),
  );
  return rows;
}

export function groupServerRows(rows: McpServerRow[], cwd: string): McpGroup[] {
  const groups = new Map<string, McpGroup>();
  for (const row of rows) {
    const scope = row.source?.scope ?? "dynamic";
    const key = scope;
    const existing = groups.get(key);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(key, { key, ...groupHeading(scope, cwd), rows: [row] });
    }
  }
  const order = new Map([
    ["project", 0],
    ["local", 1],
    ["user", 2],
    ["dynamic", 5],
  ]);
  return [...groups.values()]
    .sort(
      (a, b) => (order.get(a.key) ?? 10) - (order.get(b.key) ?? 10) || a.key.localeCompare(b.key),
    )
    .map((group) => ({
      ...group,
      rows: [...group.rows].sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

function groupHeading(scope: McpScope, cwd: string): { label: string; path?: string } {
  switch (scope) {
    case "project":
      return { label: "Project MCPs", path: join(cwd, ".mcp.json") };
    case "local":
      return {
        label: "Local MCPs",
        path: serverConfigLocation(cwd, { scope: "local" }),
      };
    case "user":
      return { label: "User MCPs", path: serverConfigLocation(cwd, { scope: "user" }) };
    case "dynamic":
      return { label: "Built-in MCPs", path: "always available" };
  }
}

/** How a server reads at a glance: its glyph and hue, the detail wording, and the list facts. */
export interface ServerStatus {
  mark: StatusMark;
  /** The `Status:` value of the server's own view. */
  detail: string;
  /** What its list row says after the name; a plain success or failure says nothing more. */
  facts: string[];
}

export function serverStatus(row: McpServerRow): ServerStatus {
  const inspection = row.inspection;
  if (inspection.status === "untrusted") {
    return status(Glyph.warning, Color.warning, "untrusted", ["untrusted"]);
  }
  if (!row.enabled || inspection.status === "disabled") {
    return status(Glyph.circleLarge, Color.muted, "disabled", []);
  }
  if (inspection.status === "needs-auth") {
    return status(Glyph.warning, Color.warning, "needs authentication", ["needs authentication"]);
  }
  if (inspection.status === "pending") return status("…", Color.muted, "connecting…", []);
  if (inspection.status === "failed") return status(Glyph.cross, Color.error, "failed", []);
  if (inspection.toolsError) {
    return status(Glyph.warning, Color.warning, "connected · tools fetch failed", [
      "tools fetch failed",
      "connected",
    ]);
  }
  if (inspection.tools.length === 0) {
    return status(Glyph.warning, Color.warning, "connected · no tools", ["no tools", "connected"]);
  }
  return status(Glyph.check, Color.success, "connected", [
    formatCount(inspection.tools.length, "tool"),
  ]);
}

function status(
  glyph: string,
  color: StatusMark["color"],
  detail: string,
  facts: string[],
): ServerStatus {
  return { mark: { glyph, color }, detail, facts };
}

export function serverMenuOptions(server: McpServerRow | undefined): McpMenuOption[] {
  if (!server) return [];
  if (server.inspection.status === "untrusted") {
    return [
      { id: "trust", label: "Use this MCP server" },
      { id: "trustAll", label: "Use this and all future MCP servers in this project" },
      { id: "reject", label: "Continue without using this MCP server" },
    ];
  }
  if (!server.enabled) return [{ id: "toggle", label: "Enable" }];
  const options: McpMenuOption[] = [];
  if (server.inspection.tools.length > 0) {
    options.push({ id: "tools", label: "View tools" });
  }
  const inlineAuthorization = hasInlineAuthorization(server.config);
  if (signsInWithOAuth(server.config)) {
    if (hasStoredSignIn(server)) {
      if (!inlineAuthorization) options.push({ id: "reauthenticate", label: "Re-authenticate" });
      options.push({ id: "clearAuth", label: "Clear authentication" });
    } else if (!inlineAuthorization) {
      options.push({ id: "authenticate", label: "Authenticate" });
    }
  }
  if (server.inspection.status !== "needs-auth" || inlineAuthorization) {
    options.push({ id: "reconnect", label: "Reconnect" });
  }
  options.push({ id: "toggle", label: "Disable" });
  return options;
}

/** The option focused when a server's menu opens: the first that keeps credentials intact. */
export function initialMenuIndex(options: readonly McpMenuOption[]): number {
  const first = options[0];
  if (!first || !CREDENTIAL_DISCARDING_OPTIONS.has(first.id)) return 0;
  return Math.max(
    0,
    options.findIndex((option) => !CREDENTIAL_DISCARDING_OPTIONS.has(option.id)),
  );
}

function signsInWithOAuth(config: McpServerConfig): boolean {
  return config.type === "http" || config.type === "sse";
}

/** Headers in the configuration authorize the server's requests without any sign-in. */
function hasConfiguredHeaders(config: McpServerConfig): boolean {
  if (config.type === "stdio") return false;
  return Object.keys(config.headers ?? {}).length > 0;
}

/** A configured Authorization header authenticates the server without any sign-in. */
function hasInlineAuthorization(config: McpServerConfig): boolean {
  if (config.type === "stdio") return false;
  return Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization");
}

export function isRemote(
  config: McpServerConfig,
): config is Extract<McpServerConfig, { url: string }> {
  return config.type !== "stdio";
}

export function capabilities(server: McpServerRow): string {
  const out: string[] = [];
  if (server.inspection.tools.length > 0) out.push("tools");
  return out.length > 0 ? out.join(" · ") : "none";
}

export function formatCount(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}
