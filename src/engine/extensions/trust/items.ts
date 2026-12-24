import type { ExtRun } from "@/engine/extensions/types.ts";
import type {
  AgentFileField,
  HeldHookAction,
  HeldItem,
} from "@/engine/folder-trust/held-content.ts";
import { maskMcpUrl, redactMcpText } from "@/kernel/mcp/display.ts";

const AGENT_FIELD_NAMES: Readonly<Record<AgentFileField, string>> = {
  permissionMode: "permission mode",
  hooks: "hooks",
  mcpServers: "servers",
};

/** An item as the client may see it: a hook's command and address pass through the server masking. */
export function maskedItem(item: HeldItem): HeldItem {
  if (item.kind !== "hook") return item;
  if (item.type === "command") return { ...item, command: redactMcpText(item.command) };
  if (item.type === "http") return { ...item, url: maskMcpUrl(item.url) };
  return item;
}

/** "a", "a and b", "a, b and c". */
export function joinedNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function hookText(action: HeldHookAction): string {
  if (action.type === "command") return action.command;
  if (action.type === "http") return action.url;
  return action.prompt;
}

function hookLabel(event: string, matcher: string): string {
  return matcher === "" || matcher === "*"
    ? `Runs on ${event}`
    : `Runs on ${event} matching ${matcher}`;
}

/** What trusting the folder lets one masked item do, and its text verbatim. */
export function heldItemRun(item: HeldItem): ExtRun {
  switch (item.kind) {
    case "hook":
      return {
        kind: "hook",
        label: hookLabel(item.event, item.matcher),
        text: hookText(item),
      };
    case "allow_rule":
      return { kind: "rule", label: "Allowed without asking", text: item.rule };
    case "extra_folder":
      return {
        kind: "files",
        label: "The agent may read and change files here",
        text: item.folder,
      };
    case "plugin_enabled":
      return { kind: "plugin", label: "Switches this plugin on", text: item.plugin };
    case "server_approval":
      return item.server === undefined
        ? {
            kind: "command",
            label: "Approves every MCP server in this folder's .mcp.json",
            text: `"${item.key}": true`,
          }
        : { kind: "command", label: "Approves this MCP server from .mcp.json", text: item.server };
    case "agent":
      return {
        kind: "files",
        label: `Agent ${item.name} sets its own ${joinedNames(item.sets.map((field) => AGENT_FIELD_NAMES[field]))}`,
        text: item.path,
      };
  }
}
