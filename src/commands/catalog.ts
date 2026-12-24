import { AGENT_STORE_LABEL } from "@/engine/import/source.ts";
import { GOAL_COMMAND_NAME } from "@/engine/queue/state.ts";
import { userMayInvokeSkill } from "@/engine/skills/overrides.ts";
import { get as getSkill } from "@/engine/skills/registry.ts";
import { commandHint } from "./hints.ts";

export type SlashKind =
  | "instant"
  | "toggle"
  | "skill"
  | "workflow"
  | "anchor"
  | "panel"
  | "auth"
  | "external";

/**
 * When a command opens a panel only the terminal can show: whatever its
 * arguments, or only with none or with one of its `panelSubcommands` first.
 */
export type PanelOpening = "always" | "bare";

export interface SlashCommand {
  name: string;
  kind: SlashKind;
  description: string;
  argumentHint?: string;
  aliases?: readonly string[];
  panel?: PanelOpening;
  panelSubcommands?: readonly string[];
}

/** `/plugins` subcommands that change something and show their result in the Plugins panel. */
export const PLUGIN_MUTATING_SUBCOMMANDS: readonly string[] = [
  "install",
  "update",
  "enable",
  "disable",
  "uninstall",
  "remove",
];

const EARLY_SKILL_ORDER = ["dream", "pr-review", "init", "loop"] as const;
const LATE_SKILL_ORDER = ["pr-security-review", "grill-me", "quorum"] as const;

function skillCommand(name: string): SlashCommand | null {
  const skill = getSkill(name);
  if (!skill?.userInvocable || !userMayInvokeSkill(skill)) return null;
  return {
    name: skill.name,
    kind: "skill",
    description: commandHint(skill.name, skill.description || "Dynamic skill"),
    ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
    ...(skill.aliases.length > 0 ? { aliases: skill.aliases } : {}),
  };
}

function skillCommands(names: readonly string[]): SlashCommand[] {
  return names.flatMap((name) => {
    const command = skillCommand(name);
    return command ? [command] : [];
  });
}

export function buildCatalog(): SlashCommand[] {
  const commands: SlashCommand[] = [
    { name: "exit", kind: "instant", description: "exit the TUI", aliases: ["quit"] },
    {
      name: "clear",
      kind: "instant",
      description: "wipe history, re-splash mascot",
    },
    {
      name: "cd",
      kind: "instant",
      description: "change the working directory",
      argumentHint: "<path>",
    },
    {
      name: "open",
      kind: "instant",
      description: "open the current directory in the file manager",
      argumentHint: "[path]",
    },
    {
      name: "code",
      kind: "instant",
      description: "open the current directory in VS Code",
      argumentHint: "[path]",
    },
    {
      name: "fast",
      kind: "toggle",
      description: "toggle fast mode - codex only",
      argumentHint: "[on|off]",
    },
    {
      name: "parallel",
      kind: "toggle",
      description: "toggle parallel agent tasks",
      argumentHint: "[on|off]",
    },
    {
      name: "copy",
      kind: "toggle",
      description: "copy the last assistant response (/copy N for older)",
      argumentHint: "[N]",
    },
    {
      name: "export",
      kind: "toggle",
      description: "export the current conversation to a file or clipboard",
      argumentHint: "[file|clipboard]",
    },
    {
      name: "toggle-memory",
      kind: "toggle",
      description: "toggle auto memory for this session",
    },
    ...skillCommands(EARLY_SKILL_ORDER),
    {
      name: "voice",
      kind: "instant",
      // The microphone and speaker are this computer's: a paired device is refused as for a panel.
      panel: "always",
      description: "start or end a spoken conversation",
    },
    {
      name: "computer-use",
      kind: "instant",
      panel: "always",
      description: "turn Computer Use on or off and check macOS permissions",
      argumentHint: "[stop|off]",
    },
    {
      name: "btw",
      kind: "instant",
      description: "Ask a quick side question without interrupting the main conversation",
      argumentHint: "<question>",
      aliases: ["sidequest"],
    },
    ...skillCommands(LATE_SKILL_ORDER),
    {
      name: "ultraplan",
      kind: "workflow",
      description: "deep multi-agent implementation plan — explore, design, critique, synthesize",
      argumentHint: "<what to plan>",
    },
    {
      name: GOAL_COMMAND_NAME,
      kind: "anchor",
      panel: "bare",
      description: "Set a goal — keep working until the condition is met",
      argumentHint: "[<condition> | clear]",
    },
    {
      name: "branch",
      kind: "anchor",
      description: "fork the conversation from here",
      argumentHint: "[name]",
    },
    {
      name: "fork",
      kind: "instant",
      description: "Spawn a background agent that inherits the full conversation",
      argumentHint: "<directive>",
    },
    {
      name: "compact",
      kind: "anchor",
      description: "summarize history, trim tokens",
      argumentHint: "[custom summarization instructions]",
    },
    {
      name: "context",
      kind: "anchor",
      description: "visualize current context usage",
    },
    { name: "help", kind: "panel", panel: "always", description: "show slash command catalog" },
    {
      name: "resume",
      kind: "panel",
      panel: "always",
      description: "pick a past session to continue",
      argumentHint: "[session id or search]",
    },
    {
      name: "rewind",
      kind: "panel",
      panel: "always",
      description: "restore the code and/or conversation to a previous point",
      aliases: ["checkpoint"],
    },
    {
      name: "config",
      kind: "panel",
      panel: "always",
      description: "show the config file path",
      argumentHint: "[details]",
    },
    {
      name: "model",
      kind: "panel",
      panel: "bare",
      description: "show or switch the active model",
      argumentHint: "[model]",
    },
    {
      name: "theme",
      kind: "panel",
      panel: "always",
      description: "show or switch the active theme",
    },
    {
      name: "effort",
      kind: "panel",
      panel: "bare",
      description: "tune reasoning effort (low/med/high/xhigh/max/auto)",
      argumentHint: "[low|medium|high|xhigh|max|auto]",
    },
    {
      name: "permissions",
      kind: "panel",
      panel: "always",
      description: "manage tool permission rules",
    },
    {
      name: "hooks",
      kind: "panel",
      panel: "always",
      description: "view or edit hooks for tool events",
    },
    {
      name: "diff",
      kind: "panel",
      panel: "always",
      description: "view uncommitted or per-turn diffs",
    },
    { name: "skills", kind: "panel", panel: "always", description: "list available skills" },
    {
      name: "memory",
      kind: "panel",
      panel: "always",
      description: "edit OTHERSIDE.md files and memory settings",
    },
    {
      name: "import",
      kind: "panel",
      panel: "always",
      description: `bring sessions in from ${AGENT_STORE_LABEL}, project by project`,
    },
    { name: "agents", kind: "panel", panel: "always", description: "manage agent configurations" },
    { name: "status", kind: "panel", panel: "always", description: "show session status" },
    { name: "usage", kind: "panel", panel: "always", description: "show provider usage" },
    { name: "stats", kind: "panel", panel: "always", description: "show provider stats" },
    {
      name: "mcp",
      kind: "panel",
      panel: "always",
      description: "manage MCP servers",
      argumentHint: "[enable|disable [server-name]]",
    },
    {
      name: "plugins",
      kind: "panel",
      panel: "bare",
      panelSubcommands: PLUGIN_MUTATING_SUBCOMMANDS,
      aliases: ["plugin"],
      description: "manage plugins and marketplaces",
      argumentHint: "[install|update|uninstall|enable|disable <plugin@marketplace>|list]",
    },
    {
      name: "marketplace",
      kind: "instant",
      description: "manage plugin marketplaces",
      argumentHint: "[add <source>|remove <name>|update [name]|list]",
    },
    {
      name: "reload",
      kind: "instant",
      description: "reload all skills, agents, plugins, and MCP servers without restarting",
    },
    {
      name: "keybindings",
      kind: "instant",
      description: "edit key bindings in $EDITOR",
    },
    {
      name: "add-dir",
      kind: "instant",
      description: "add a working directory the session may reach",
    },
    {
      name: "tasks",
      kind: "panel",
      panel: "always",
      description: "list and manage background tasks",
    },
    {
      name: "bashes",
      kind: "panel",
      panel: "always",
      description: "list and manage background shells",
    },
    {
      name: "workflows",
      kind: "panel",
      panel: "always",
      description: "list and manage background workflows",
    },
    {
      name: "remote",
      kind: "panel",
      panel: "always",
      description: "link a phone and manage remote sessions",
    },
    {
      name: "login",
      kind: "auth",
      panel: "always",
      description: "sign in to a provider",
      argumentHint: "[provider]",
    },
    {
      name: "logout",
      kind: "auth",
      description: "sign out from a provider",
      argumentHint: "[provider]",
    },
  ];
  return commands.map((command) => ({
    ...command,
    description: commandHint(command.name, command.description),
  }));
}

export const CATALOG: SlashCommand[] = new Proxy([] as SlashCommand[], {
  get(_target, property) {
    const catalog = buildCatalog();
    const value = Reflect.get(catalog, property, catalog);
    return typeof value === "function" ? value.bind(catalog) : value;
  },
});
