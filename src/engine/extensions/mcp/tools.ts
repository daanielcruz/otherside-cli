import type { ConfirmationContent } from "@/engine/extensions/confirmations.ts";
import type { ExtAction, ExtField, ExtForm, ExtRow, ExtScope } from "@/engine/extensions/types.ts";
import { projectSettingsPath, userSettingsPath } from "@/kernel/config/scope.ts";
import { schemaProperties } from "@/kernel/mcp/protocol/tool-schema.ts";
import type { McpToolInfo } from "@/kernel/mcp/protocol/types.ts";
import { wireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import {
  hasWholeToolDenyRule,
  type PermissionRule,
  serializeRuleValue,
} from "@/kernel/permissions/index.ts";
import type { RuleFileScope } from "@/kernel/permissions/rule-file.ts";
import { opaqueId } from "./servers.ts";

const DESCRIPTION_LIMIT = 2000;
const ROW_DESCRIPTION_LIMIT = 300;

export const MCP_TOOL_ACTIONS = {
  off: { id: "tool_off", label: "Turn off", effect: "change" },
  on: { id: "tool_on", label: "Turn on", effect: "execute" },
} as const satisfies Record<string, ExtAction>;

/** A whole-tool deny rule that keeps a tool from the model, and the settings that hold it. */
export interface McpToolDenyRule {
  text: string;
  /** Absent for settings given to this run alone. */
  scope?: ExtScope;
  /** The file that holds it, or the kind of settings when there is no one file to name. */
  location: string;
  /** It names exactly this tool, in a file this area writes, so turning the tool on removes it. */
  removable?: RuleFileScope;
}

/** One tool of a checked server, with the rules that keep it from the model. */
export interface McpToolView {
  rowId: string;
  tool: McpToolInfo;
  wireName: string;
  denyRules: McpToolDenyRule[];
}

export function mcpToolRowId(serverRowId: string, toolName: string): string {
  return opaqueId("tool", serverRowId, toolName);
}

function ruleSettings(
  rule: PermissionRule,
  directory: string | undefined,
): Pick<McpToolDenyRule, "scope" | "location"> & { writable?: RuleFileScope } {
  switch (rule.source) {
    case "userSettings":
      return { scope: "user", location: userSettingsPath(), writable: "user" };
    case "projectSettings":
    case "localSettings": {
      // Read only for a directory: a list without one loads no project's rules.
      const scope = rule.source === "projectSettings" ? "project" : "local";
      return { scope, location: projectSettingsPath(directory!, scope), writable: scope };
    }
    case "policySettings":
      return { scope: "managed", location: "managed settings" };
    default:
      return { location: "this run's settings" };
  }
}

/** The whole-tool deny rules that keep `wireName` from the model, in the order they are read. */
function denyRules(
  wireName: string,
  rules: readonly PermissionRule[],
  directory: string | undefined,
): McpToolDenyRule[] {
  return rules
    .filter((rule) => hasWholeToolDenyRule([rule], wireName))
    .map((rule) => {
      const text = serializeRuleValue(rule.ruleValue);
      const { writable, ...settings } = ruleSettings(rule, directory);
      return {
        text,
        ...settings,
        ...(writable && text === wireName ? { removable: writable } : {}),
      };
    });
}

export function mcpToolViews(
  serverName: string,
  serverRowId: string,
  tools: readonly McpToolInfo[],
  rules: readonly PermissionRule[],
  directory: string | undefined,
): McpToolView[] {
  return tools.map((tool) => {
    const wireName = wireToolName(serverName, tool.name);
    return {
      rowId: mcpToolRowId(serverRowId, tool.name),
      tool,
      wireName,
      denyRules: denyRules(wireName, rules, directory),
    };
  });
}

function turnedOffBy(rule: McpToolDenyRule): string {
  return `Turned off by ${rule.text} in ${rule.location}.`;
}

/** The first rule turning the tool on cannot remove: one wider than this tool, or not ours to write. */
export function toolOnBlockedBy(view: McpToolView): McpToolDenyRule | undefined {
  return view.denyRules.find((rule) => rule.removable === undefined);
}

function toolTitle(tool: McpToolInfo): string {
  return tool.title?.trim() || tool.name;
}

function firstLine(text: string, limit: number): string | undefined {
  const line = text
    .split("\n")
    .find((candidate) => candidate.trim())
    ?.trim();
  return line === undefined ? undefined : line.slice(0, limit);
}

export function mcpToolRow(view: McpToolView, source: ExtRow["source"]): ExtRow {
  const [first] = view.denyRules;
  const blocked = toolOnBlockedBy(view);
  const description = firstLine(view.tool.description, ROW_DESCRIPTION_LIMIT);
  return {
    id: view.rowId,
    kind: "mcp_tool",
    title: toolTitle(view.tool),
    ...(description ? { description } : {}),
    group: "tools",
    source,
    state: first
      ? { tone: "off", label: "Off", detail: turnedOffBy(first) }
      : { tone: "ok", label: "On" },
    actions: first
      ? [blocked ? { ...MCP_TOOL_ACTIONS.on, disabled: turnedOffBy(blocked) } : MCP_TOOL_ACTIONS.on]
      : [MCP_TOOL_ACTIONS.off],
    hasDetail: false,
  };
}

/** A tool as the server's detail carries it. */
export function mcpToolDetail(view: McpToolView) {
  const { tool } = view;
  const [first] = view.denyRules;
  return {
    rowId: view.rowId,
    name: tool.name,
    wireName: view.wireName,
    ...(tool.title ? { title: tool.title } : {}),
    description: tool.description.slice(0, DESCRIPTION_LIMIT),
    ...(tool.readOnlyHint ? { readOnly: true } : {}),
    ...(tool.destructiveHint ? { destructive: true } : {}),
    ...(tool.openWorldHint ? { openWorld: true } : {}),
    parameters: schemaProperties(tool.inputSchema).map(({ description, ...parameter }) => ({
      ...parameter,
      ...(description ? { description } : {}),
    })),
    enabled: first === undefined,
    ...(first?.scope ? { disabledBy: { scope: first.scope, label: turnedOffBy(first) } } : {}),
  };
}

const RULE_SCOPES = [
  { value: "local", label: "Local", description: "Only for you, only in this project." },
  {
    value: "project",
    label: "Project",
    description: "Shared with everyone who uses this repository.",
  },
  { value: "user", label: "User", description: "Every project on this machine." },
] as const satisfies ReadonlyArray<{ value: RuleFileScope; label: string; description: string }>;

export function toolScopeField(directory: string | undefined): ExtField {
  return {
    id: "scope",
    label: "Where",
    kind: "choice",
    optional: false,
    default: directory === undefined ? "user" : "local",
    options: RULE_SCOPES.filter((scope) => directory !== undefined || scope.value === "user"),
  };
}

export function toolOffForm(view: McpToolView, directory: string | undefined): ExtForm {
  return {
    title: `Turn off ${toolTitle(view.tool)}`,
    description: `Adds the rule ${view.wireName} to the deny rules of the settings you choose. Conversations that use them stop offering the tool from their next request.`,
    submitLabel: "Turn off",
    fields: [toolScopeField(directory)],
  };
}

export function toolOnConfirmation(view: McpToolView): ConfirmationContent {
  const removed = view.denyRules.filter((rule) => rule.removable !== undefined);
  return {
    title: `Turn on "${toolTitle(view.tool)}"?`,
    effect: "execute",
    summary: `Conversations offer ${view.wireName} to the model again from their next request.`,
    runs: removed.map((rule) => ({
      kind: "rule",
      label: `Removes this deny rule from ${rule.location}`,
      text: rule.text,
    })),
    warnings: [],
    confirmLabel: "Turn on",
    danger: false,
  };
}
