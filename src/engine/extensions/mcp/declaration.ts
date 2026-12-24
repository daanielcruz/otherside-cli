import type { ExtAreaDeclaration, ExtScopeDeclaration } from "@/engine/extensions/types.ts";
import type { WritableMcpScope } from "@/kernel/mcp/config.ts";

export const MCP_AREA = "mcp";
export const MCP_SERVERS_VIEW = "servers";

const SCOPES = {
  user: {
    id: "user",
    label: "User",
    description: "Available in every project on this machine.",
    needsDirectory: false,
    writable: true,
  },
  project: {
    id: "project",
    label: "Project",
    description: "Shared with everyone who uses this repository (.mcp.json).",
    needsDirectory: true,
    writable: true,
  },
  local: {
    id: "local",
    label: "Local",
    description: "Only for you, only in this project.",
    needsDirectory: true,
    writable: true,
  },
  plugin: {
    id: "plugin",
    label: "Plugin",
    description: "Provided by an installed plugin.",
    needsDirectory: false,
    writable: false,
  },
} as const satisfies Record<string, ExtScopeDeclaration>;

export const MCP_AREA_DECLARATION: ExtAreaDeclaration = {
  id: MCP_AREA,
  label: "MCP servers",
  description: "Servers that give the agent extra tools.",
  views: [{ id: MCP_SERVERS_VIEW, label: "Servers" }],
  scopes: [SCOPES.user, SCOPES.project, SCOPES.local, SCOPES.plugin],
  search: false,
};

export function mcpScopeDeclaration(scope: WritableMcpScope | "plugin"): ExtScopeDeclaration {
  return SCOPES[scope];
}
