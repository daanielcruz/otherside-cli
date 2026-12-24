import { readFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { findUniqueModel } from "@/engine/model/catalog.ts";
import { PLUGIN_INSTALL_SCOPES } from "@/engine/plugins/identity.ts";
import { SCAFFOLD_COMPONENTS } from "@/engine/plugins/scaffold.ts";
import { MCP_CONFIG_SCOPES } from "@/kernel/mcp/config.ts";
import { MCP_ADD_TRANSPORTS } from "@/kernel/mcp/protocol/constants.ts";
import { type PermissionMode, parsePermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { type ImportCommand, parseImportCommand } from "@/modes/import/command.ts";

export type ThinkingDisplay = "summarized" | "omitted";

export interface TerminalInvocation {
  action: string;
  positionals: string[];
  options: Record<string, string | boolean | string[]>;
}

export type CliMode =
  | {
      kind: "interactive";
      yolo: boolean;
      permissionMode: PermissionMode | null;
      resumeSessionId: string | null;
      resumeLatest: boolean;
      /** `--fork-session`: with a resume, continue in a copy of the session. */
      forkSession?: boolean;
      /** `--sign-in <id or label>`: the extra sign-in a new session or a fork starts on. */
      signIn?: string | null;
      model: string | null;
      effort: string | null;
      thinkingDisplay: ThinkingDisplay | null;
      provider: string | null;
      /** `--worktree [name]`: enter a session worktree at launch (null name = auto). */
      worktree: { name: string | null } | null;
      /** `--tmux`: with `--worktree`, also create a companion tmux session in it. */
      tmux: boolean;
    }
  | {
      kind: "print";
      prompt: string;
      yolo: boolean;
      permissionMode: PermissionMode | null;
      outputFormat: "text" | "json" | "stream-json";
      verbose: boolean;
      model: string | null;
      effort: string | null;
      thinkingDisplay: ThinkingDisplay | null;
      provider: string | null;
      resumeSessionId: string | null;
      resumeLatest: boolean;
      sessionId?: string | null;
      forkSession?: boolean;
      /** `--sign-in <id or label>`: the extra sign-in a new session or a fork starts on. */
      signIn?: string | null;
      addDirs?: string[];
      maxTurns: number | null;
      maxBudgetUsd?: number | null;
      fallbackRoute?: ProviderModelRoute | null;
      systemPrompt?: string | null;
      appendSystemPrompt?: string | null;
      includePartialMessages?: boolean;
      mcpConfigs?: string[];
      agentsJson?: string | null;
      jsonSchema?: Record<string, unknown> | null;
      /** `--worktree [name]`: enter a session worktree at launch (null name = auto). */
      worktree: { name: string | null } | null;
      /** `--tmux`: with `--worktree`, also create a companion tmux session in it. */
      tmux: boolean;
    }
  | { kind: "logout"; provider: string | null }
  | { kind: "statusline" }
  | { kind: "acp" }
  | { kind: "piped" }
  | { kind: "version" }
  | { kind: "help"; topic?: string }
  | { kind: "mcp"; command: TerminalInvocation }
  | { kind: "plugin"; command: TerminalInvocation & { marketplace: boolean } }
  /** `otherside import …`; a null command asks for its help. */
  | { kind: "import"; command: ImportCommand | null }
  | { kind: "error"; message: string; code: number };

interface TerminalOptionDefinition {
  key: string;
  flags: readonly string[];
  value?: "one" | "many" | "repeat";
  hint?: string;
  description: string;
}

const TERMINAL_OPTIONS: readonly TerminalOptionDefinition[] = [
  {
    key: "scope",
    flags: ["-s", "--scope"],
    value: "one",
    hint: "scope",
    description: "Configuration scope: user, project, or local",
  },
  {
    key: "transport",
    flags: ["-t", "--transport"],
    value: "one",
    hint: "transport",
    description: "Transport: stdio (default), sse, http",
  },
  {
    key: "env",
    flags: ["-e", "--env"],
    value: "many",
    hint: "env...",
    description: "Set environment variables (KEY=value)",
  },
  {
    key: "header",
    flags: ["-H", "--header"],
    value: "many",
    hint: "header...",
    description: "Set HTTP/SSE headers (Header-Name: value)",
  },
  {
    key: "clientId",
    flags: ["--client-id"],
    value: "one",
    hint: "clientId",
    description: "OAuth client ID for HTTP/SSE servers",
  },
  {
    key: "clientSecret",
    flags: ["--client-secret"],
    description: "Prompt for OAuth client secret (or set MCP_CLIENT_SECRET)",
  },
  {
    key: "callbackPort",
    flags: ["--callback-port"],
    value: "one",
    hint: "port",
    description: "Fixed port for OAuth callback",
  },
  { key: "json", flags: ["--json"], description: "Output as JSON (same exit codes)" },
  { key: "strict", flags: ["--strict"], description: "Treat validation warnings as errors" },
  {
    key: "profile",
    flags: ["--profile"],
    value: "one",
    hint: "profile",
    description: "Validation profile (directory)",
  },
  {
    key: "available",
    flags: ["--available"],
    description: "Include available marketplace plugins (requires --json)",
  },
  {
    key: "description",
    flags: ["--description"],
    value: "one",
    hint: "text",
    description: "Manifest description",
  },
  {
    key: "author",
    flags: ["--author"],
    value: "one",
    hint: "name",
    description: "Author name (default: git config user.name)",
  },
  {
    key: "authorEmail",
    flags: ["--author-email"],
    value: "one",
    hint: "email",
    description: "Author email (default: git config user.email)",
  },
  {
    key: "with",
    flags: ["--with"],
    value: "many",
    hint: "components...",
    description: `Also scaffold: ${SCAFFOLD_COMPONENTS.join(", ")}`,
  },
  {
    key: "force",
    flags: ["-f", "--force"],
    description: "Overwrite an existing plugin manifest directory",
  },
  {
    key: "sparse",
    flags: ["--sparse"],
    value: "many",
    hint: "paths...",
    description: "Limit git checkout to specific directories",
  },
  {
    key: "config",
    flags: ["--config"],
    value: "repeat",
    hint: "key=value",
    description: "Set a declared plugin userConfig option (repeatable)",
  },
  {
    key: "marketplace",
    flags: ["--marketplace"],
    value: "one",
    hint: "source",
    description: "Add this marketplace before installing",
  },
  {
    key: "yes",
    flags: ["-y", "--yes"],
    description: "Accept a displayed marketplace-declared command",
  },
  {
    key: "acceptCommand",
    flags: ["--accept-command"],
    value: "one",
    hint: "sha256",
    description: "Accept exactly the previously displayed command digest",
  },
  {
    key: "registry",
    flags: ["--registry"],
    value: "one",
    hint: "url",
    description: "Registry for an npm package install",
  },
  {
    key: "keepData",
    flags: ["--keep-data"],
    description: "Preserve the plugin's persistent data directory",
  },
  {
    key: "prune",
    flags: ["--prune"],
    description: "Remove auto-installed dependencies no longer needed",
  },
  { key: "all", flags: ["-a", "--all"], description: "Disable all enabled plugins" },
];

interface TerminalCommandDefinition {
  family: "mcp" | "plugin" | "marketplace";
  action: string;
  aliases?: readonly string[];
  arguments: readonly string[];
  minimum: number;
  variadic?: boolean;
  options: readonly string[];
  defaultScope?: string;
  description: string;
}

const TERMINAL_COMMANDS: readonly TerminalCommandDefinition[] = [
  {
    family: "mcp",
    action: "add",
    arguments: ["name", "commandOrUrl", "args..."],
    minimum: 2,
    variadic: true,
    options: ["scope", "transport", "env", "header", "clientId", "clientSecret", "callbackPort"],
    defaultScope: "local",
    description: "Add an MCP server to otherside",
  },
  {
    family: "mcp",
    action: "add-json",
    arguments: ["name", "json"],
    minimum: 2,
    options: ["scope", "clientSecret"],
    defaultScope: "local",
    description: "Add a stdio, SSE, HTTP, or WebSocket MCP server with JSON",
  },
  {
    family: "mcp",
    action: "remove",
    arguments: ["name"],
    minimum: 1,
    options: ["scope"],
    description: "Remove an MCP server (auto-detect scope)",
  },
  {
    family: "mcp",
    action: "list",
    arguments: [],
    minimum: 0,
    options: [],
    description:
      "List configured servers and check health; unapproved project servers are not connected",
  },
  {
    family: "mcp",
    action: "get",
    arguments: ["name"],
    minimum: 1,
    options: [],
    description: "Show server details and health without exposing secrets",
  },
  {
    family: "mcp",
    action: "reset-project-choices",
    arguments: [],
    minimum: 0,
    options: [],
    description: "Reset this project's .mcp.json approvals and rejections",
  },
  {
    family: "plugin",
    action: "init",
    aliases: ["new"],
    arguments: ["name"],
    minimum: 1,
    options: ["description", "author", "authorEmail", "with", "force"],
    description: "Scaffold a plugin in the config root's skills/<name>/ directory",
  },
  {
    family: "plugin",
    action: "validate",
    arguments: ["path"],
    minimum: 1,
    options: ["strict", "json", "profile"],
    description: "Validate a plugin, marketplace, or component directory",
  },
  {
    family: "plugin",
    action: "list",
    arguments: [],
    minimum: 0,
    options: ["json", "available"],
    description: "List installed plugins",
  },
  {
    family: "plugin",
    action: "install",
    aliases: ["i"],
    arguments: ["plugin"],
    minimum: 1,
    options: ["scope", "config", "yes", "acceptCommand", "json", "registry", "marketplace"],
    defaultScope: "user",
    description: "Install a plugin from available marketplaces (plugin@marketplace)",
  },
  {
    family: "plugin",
    action: "uninstall",
    aliases: ["remove", "rm"],
    arguments: ["plugin"],
    minimum: 1,
    options: ["scope", "keepData", "prune", "yes", "json"],
    defaultScope: "user",
    description: "Uninstall an installed plugin",
  },
  {
    family: "plugin",
    action: "enable",
    arguments: ["plugin"],
    minimum: 1,
    options: ["scope", "json"],
    description: "Enable a plugin (auto-detect scope)",
  },
  {
    family: "plugin",
    action: "disable",
    arguments: ["plugin"],
    minimum: 0,
    options: ["all", "scope", "json"],
    description: "Disable a plugin, or all enabled plugins with --all",
  },
  {
    family: "plugin",
    action: "update",
    arguments: ["plugin"],
    minimum: 1,
    options: ["scope", "yes", "acceptCommand", "json"],
    description: "Update an installed plugin to the latest version",
  },
  {
    family: "marketplace",
    action: "add",
    arguments: ["source"],
    minimum: 1,
    options: ["sparse", "scope", "json"],
    defaultScope: "user",
    description: "Add a marketplace from a URL, path, or GitHub repo",
  },
  {
    family: "marketplace",
    action: "list",
    arguments: [],
    minimum: 0,
    options: ["json"],
    description: "List configured marketplaces",
  },
  {
    family: "marketplace",
    action: "remove",
    aliases: ["rm"],
    arguments: ["name"],
    minimum: 1,
    options: ["scope", "json"],
    description: "Remove a marketplace (all scopes unless specified)",
  },
  {
    family: "marketplace",
    action: "update",
    arguments: ["name"],
    minimum: 0,
    options: ["json"],
    description: "Refresh a marketplace, or all configured marketplaces",
  },
];

function commandPath(command: TerminalCommandDefinition): string {
  return `${command.family === "marketplace" ? "plugin marketplace" : command.family} ${command.action}`;
}

export function terminalCommandHelp(topic: string): string {
  const command = TERMINAL_COMMANDS.find((candidate) => commandPath(candidate) === topic);
  const family =
    topic === "mcp" ? "mcp" : topic === "plugin marketplace" ? "marketplace" : "plugin";
  if (!command) {
    return [
      `Usage: otherside ${topic} [options] [command]`,
      "",
      family === "mcp"
        ? "Configure and manage MCP servers"
        : family === "marketplace"
          ? "Manage plugin marketplaces"
          : "Manage otherside plugins (alias: plugins)",
      "",
      "Commands:",
      ...TERMINAL_COMMANDS.filter((candidate) => candidate.family === family).map(
        (candidate) =>
          `  ${commandUsage(candidate)}  ${candidate.description}${candidate.aliases ? ` (aliases: ${candidate.aliases.join(", ")})` : ""}`,
      ),
      ...(family === "plugin" ? ["  marketplace  Manage plugin marketplaces"] : []),
      "  help [command]  Display help for command",
      "",
    ].join("\n");
  }
  return [
    `Usage: otherside ${commandPath(command)}${command.arguments.length ? ` ${commandUsage(command).slice(command.action.length + 1)}` : ""} [options]`,
    "",
    command.description,
    "",
    "Options:",
    ...TERMINAL_OPTIONS.filter((option) => command.options.includes(option.key)).map((option) => {
      const flags =
        command.family === "marketplace" && option.key === "scope" ? ["--scope"] : option.flags;
      const description = option.key === "scope" ? terminalScopeHelp(command) : option.description;
      return `  ${flags.join(", ")}${option.value ? ` <${option.hint}>` : ""}  ${description}`;
    }),
    "  -h, --help  Display help for command",
    ...(command.family === "mcp" && command.action === "add"
      ? [
          "",
          "Examples:",
          "  otherside mcp add --transport http example https://example.test/mcp",
          "  otherside mcp add example -e API_KEY=value -- my-server --subprocess-flag",
        ]
      : []),
    "",
  ].join("\n");
}

function terminalScopeHelp(command: TerminalCommandDefinition): string {
  if (command.family === "mcp") {
    return `Configuration scope (local, user, or project)${command.defaultScope ? ` (default: ${command.defaultScope})` : " — omit to auto-detect"}`;
  }
  if (command.family === "marketplace" && command.action === "remove")
    return "Remove declaration from user, project, or local settings; omit to remove from every scope";
  const choices =
    command.action === "update" ? [...PLUGIN_INSTALL_SCOPES, "managed"] : PLUGIN_INSTALL_SCOPES;
  return `${command.family === "marketplace" ? "Declaration" : "Installation"} scope: ${choices.join(", ")} (default: ${command.defaultScope ?? "auto-detect"})`;
}

function commandUsage(command: TerminalCommandDefinition): string {
  return [
    command.action,
    ...command.arguments.map((argument, index) =>
      index < command.minimum ? `<${argument}>` : `[${argument}]`,
    ),
  ].join(" ");
}

function parseTerminalCommand(tokens: string[]): CliMode {
  const family =
    tokens[0] === "mcp" ? "mcp" : tokens[1] === "marketplace" ? "marketplace" : "plugin";
  const path = family === "marketplace" ? "plugin marketplace" : family;
  const actionIndex = family === "marketplace" ? 2 : 1;
  let action = tokens[actionIndex];
  const helpCommand = action === "help";
  if (helpCommand) action = tokens[actionIndex + 1];
  if (!action || action === "--help" || action === "-h") return { kind: "help", topic: path };
  const definition = TERMINAL_COMMANDS.find(
    (candidate) =>
      candidate.family === family &&
      (candidate.action === action || candidate.aliases?.includes(action)),
  );
  if (!definition) return { kind: "error", message: `error: unknown command '${action}'`, code: 1 };
  if (helpCommand) return { kind: "help", topic: commandPath(definition) };
  const invocation: TerminalInvocation = {
    action: definition.action,
    positionals: [],
    options: {},
  };
  try {
    for (let index = actionIndex + 1; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token === "--") {
        invocation.positionals.push(...tokens.slice(index + 1));
        break;
      }
      if (token === "--help" || token === "-h")
        return { kind: "help", topic: commandPath(definition) };
      if (!token.startsWith("-")) {
        invocation.positionals.push(token);
        continue;
      }
      const equalIndex = token.startsWith("--") ? token.indexOf("=") : -1;
      const flag = equalIndex < 0 ? token : token.slice(0, equalIndex);
      const option = TERMINAL_OPTIONS.find(
        (candidate) =>
          definition.options.includes(candidate.key) &&
          candidate.flags.some(
            (candidateFlag) =>
              candidateFlag === flag ||
              (candidateFlag.length === 2 &&
                token.startsWith(candidateFlag) &&
                token.length > 2 &&
                candidate.value !== undefined),
          ),
      );
      if (
        !option ||
        (family === "marketplace" && option.key === "scope" && !token.startsWith("--"))
      )
        throw new Error(`error: unknown option '${flag}'`);
      const attached =
        equalIndex >= 0
          ? token.slice(equalIndex + 1)
          : option.flags.includes(flag)
            ? undefined
            : token.slice(2);
      if (!option.value) {
        if (attached !== undefined)
          throw new Error(`error: option '${flag}' does not take a value`);
        invocation.options[option.key] = true;
        continue;
      }
      const values: string[] = [];
      if (attached !== undefined) values.push(attached);
      else if (
        tokens[index + 1] !== undefined &&
        (!tokens[index + 1]!.startsWith("-") ||
          (option.key === "callbackPort" && /^-\d/.test(tokens[index + 1]!)))
      )
        values.push(tokens[++index]!);
      if (values.length === 0)
        throw new Error(`error: option '${flag} <${option.hint}>' argument missing`);
      if (option.value === "many" && attached === undefined) {
        while (tokens[index + 1] !== undefined && !tokens[index + 1]!.startsWith("-"))
          values.push(tokens[++index]!);
      }
      if (option.value === "one") invocation.options[option.key] = values[0]!;
      else {
        const previous = invocation.options[option.key];
        invocation.options[option.key] = [...(Array.isArray(previous) ? previous : []), ...values];
      }
    }
    if (invocation.positionals.length < definition.minimum)
      throw new Error(
        `error: missing required argument '${definition.arguments[invocation.positionals.length]}'`,
      );
    if (!definition.variadic && invocation.positionals.length > definition.arguments.length)
      throw new Error(
        `error: too many arguments for '${definition.action}'. Expected ${definition.arguments.length} argument${definition.arguments.length === 1 ? "" : "s"} but got ${invocation.positionals.length}.`,
      );
    const scope = invocation.options.scope ?? definition.defaultScope;
    if (typeof scope === "string") {
      const allowed: readonly string[] =
        family === "mcp"
          ? MCP_CONFIG_SCOPES
          : definition.action === "update" && family === "plugin"
            ? [...PLUGIN_INSTALL_SCOPES, "managed"]
            : PLUGIN_INSTALL_SCOPES;
      if (!allowed.includes(scope)) {
        if (family === "marketplace")
          throw new Error(`Invalid scope '${scope}'. Use: user, project, or local`);
        if (family === "plugin" && ["enable", "disable", "update"].includes(definition.action))
          throw new Error(`Invalid scope "${scope}". Valid scopes: ${allowed.join(", ")}`);
        throw new Error(
          `Invalid scope: ${scope}. Must be one of: ${allowed.join(", ")}${family === "plugin" ? "." : ""}`,
        );
      }
      invocation.options.scope = scope;
    }
    const transport = invocation.options.transport;
    if (
      transport !== undefined &&
      !MCP_ADD_TRANSPORTS.some(
        (candidate) => candidate === (transport === "streamable-http" ? "http" : transport),
      )
    )
      throw new Error(
        `Invalid transport type: ${transport}. Must be one of: stdio, sse, http (or streamable-http)`,
      );
    if (invocation.options.yes && invocation.options.acceptCommand)
      throw new Error(
        "error: option '--accept-command <sha256>' cannot be used with option '--yes'",
      );
    return family === "mcp"
      ? { kind: "mcp", command: invocation }
      : { kind: "plugin", command: { ...invocation, marketplace: family === "marketplace" } };
  } catch (error) {
    return {
      kind: "error",
      message: error instanceof Error ? error.message : "Invalid command",
      code: 1,
    };
  }
}

const PERMISSION_MODE_ALIASES: Record<string, PermissionMode> = {
  acceptedits: "accept-edits",
  acceptEdits: "accept-edits",
  bypass: "yolo",
  bypassPermissions: "yolo",
};

function parseCliPermissionMode(raw: string | null): PermissionMode | null {
  if (raw === null) return null;
  return PERMISSION_MODE_ALIASES[raw] ?? parsePermissionMode(raw) ?? null;
}

function parseThinkingDisplay(raw: string | null): ThinkingDisplay | null {
  if (raw === "summarized" || raw === "omitted") return raw;
  return null;
}

// Flags that consume the following argv token as their value. The print-mode
// positional collector must skip both the flag and its value, otherwise a
// flag value (e.g. `--output-format json`) is mistaken for the prompt.
const PRINT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--output-format",
  "--model",
  "--provider",
  "--sign-in",
  "--effort",
  "--thinking-display",
  "--permission-mode",
  "--settings",
  "--resume",
  "--session-id",
  "--add-dir",
  "--max-turns",
  "--max-budget-usd",
  "--fallback-model",
  "--system-prompt",
  "--append-system-prompt",
  "--allowedTools",
  "--allowed-tools",
  "--disallowedTools",
  "--disallowed-tools",
  "--plugin-dir",
  "--mcp-config",
  "--agents",
  "--json-schema",
]);

function parseOutputFormat(raw: string | null): "text" | "json" | "stream-json" {
  if (raw === "stream-json") return "stream-json";
  if (raw === "json") return "json";
  return "text";
}

function parsePositiveInt(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseNonNegativeUsd(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateInlineMcpConfig(rawConfigs: string[]): string | null {
  for (const raw of rawConfigs) {
    const trimmed = raw.trimStart();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return `otherside: invalid --mcp-config JSON (${error instanceof Error ? error.message : String(error)})`;
    }
    if (!isObjectRecord(parsed) || !isObjectRecord(parsed.mcpServers)) {
      return "otherside: invalid --mcp-config (expected JSON object with mcpServers object)";
    }
  }
  return null;
}

function validateAgentsJson(raw: string | null): string | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return `otherside: invalid --agents JSON (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!isObjectRecord(parsed)) return "otherside: invalid --agents (expected JSON object)";
  for (const [name, def] of Object.entries(parsed)) {
    if (!isObjectRecord(def))
      return `otherside: invalid --agents entry "${name}" (expected object)`;
    if (typeof def.description !== "string" || def.description.trim().length === 0) {
      return `otherside: invalid --agents entry "${name}" (missing description)`;
    }
    if (typeof def.prompt !== "string" || def.prompt.trim().length === 0) {
      return `otherside: invalid --agents entry "${name}" (missing prompt)`;
    }
    if (
      def.tools !== undefined &&
      (!Array.isArray(def.tools) || !def.tools.every((tool) => typeof tool === "string"))
    ) {
      return `otherside: invalid --agents entry "${name}" (tools must be strings)`;
    }
    if (def.model !== undefined && typeof def.model !== "string") {
      return `otherside: invalid --agents entry "${name}" (model must be a string)`;
    }
  }
  return null;
}

type JsonSchemaParseResult =
  | { schema: Record<string, unknown> | null; error: null }
  | { schema: null; error: string };

function parseJsonSchemaOption(raw: string | null): JsonSchemaParseResult {
  if (raw === null) return { schema: null, error: null };
  let text: string;
  try {
    text = raw.trimStart().startsWith("{") ? raw : readFileSync(resolve(raw), "utf8");
  } catch (error) {
    return {
      schema: null,
      error: `otherside: invalid --json-schema (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      schema: null,
      error: `otherside: invalid --json-schema JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!isObjectRecord(parsed)) {
    return { schema: null, error: "otherside: invalid --json-schema (expected JSON object)" };
  }
  return { schema: parsed, error: null };
}

/**
 * `-w, --worktree [name]` — the value is optional: a following token is the
 * name only when it is not another flag; `--worktree=name` binds explicitly.
 */
function worktreeOption(argv: string[]): { name: string | null } | null {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--worktree" || arg === "-w") {
      const next = argv[i + 1];
      return { name: next && !next.startsWith("-") ? next : null };
    }
    if (arg.startsWith("--worktree=")) {
      const value = arg.slice("--worktree=".length);
      return { name: value.length > 0 ? value : null };
    }
  }
  return null;
}

/** `--tmux` (and its `--tmux=classic` spelling) — only meaningful with `--worktree`. */
function tmuxOption(argv: string[]): boolean {
  return argv.includes("--tmux") || argv.includes("--tmux=classic");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(raw: string): boolean {
  return UUID_RE.test(raw);
}

export function parseArgs(argv: string[]): CliMode {
  if (argv[2] === "acp") return { kind: "acp" };
  if (argv[2] === "import") {
    const command = parseImportCommand(argv.slice(3));
    if (typeof command === "string") return { kind: "error", message: command, code: 2 };
    return { kind: "import", command };
  }
  if (argv[2] === "mcp" || argv[2] === "plugin" || argv[2] === "plugins") {
    return parseTerminalCommand(argv.slice(2));
  }
  if (argv.includes("--version") || argv.includes("-v")) return { kind: "version" };
  if (argv.includes("--help") || argv.includes("-h")) return { kind: "help" };
  if (argv.includes("--statusline")) return { kind: "statusline" };
  if (argv[2] === "logout") {
    return {
      kind: "logout",
      provider: optionValue(argv, "--provider") ?? positionalAfter(argv, "logout"),
    };
  }
  applyCliFlagsToEnv(argv);
  const permissionModeRaw = optionValue(argv, "--permission-mode");
  const permissionMode = parseCliPermissionMode(permissionModeRaw);
  // An explicitly-passed but unrecognized --permission-mode is a hard CLI error,
  // never a silent fallback to config default.
  if (permissionModeRaw !== null && permissionMode === null) {
    return {
      kind: "error",
      message: `otherside: invalid --permission-mode "${permissionModeRaw}" (expected: default, acceptEdits, bypassPermissions)`,
      code: 1,
    };
  }
  const thinkingDisplayRaw = optionValue(argv, "--thinking-display");
  const thinkingDisplay = parseThinkingDisplay(thinkingDisplayRaw);
  if (thinkingDisplayRaw !== null && thinkingDisplay === null) {
    return {
      kind: "error",
      message: `otherside: invalid --thinking-display "${thinkingDisplayRaw}" (expected: summarized or omitted)`,
      code: 1,
    };
  }
  const yolo =
    argv.includes("--yolo") ||
    argv.includes("--dangerously-skip-permissions") ||
    permissionMode === "yolo";
  const printIdx = printFlagIndex(argv);
  if (printIdx >= 0) {
    const prompt = consumePrintPrompt(argv, printIdx);
    const outputFormat = parseOutputFormat(optionValue(argv, "--output-format"));
    const sessionId = optionValue(argv, "--session-id");
    if (sessionId !== null && !isUuid(sessionId)) {
      return {
        kind: "error",
        message: `otherside: invalid --session-id "${sessionId}" (expected UUID)`,
        code: 1,
      };
    }
    const budgetRaw = optionValue(argv, "--max-budget-usd");
    const maxBudgetUsd = parseNonNegativeUsd(budgetRaw);
    if (budgetRaw !== null && maxBudgetUsd === null) {
      return {
        kind: "error",
        message: `otherside: invalid --max-budget-usd "${budgetRaw}" (expected non-negative number)`,
        code: 1,
      };
    }
    const fallbackModel = optionValue(argv, "--fallback-model");
    const fallbackModelEntry = fallbackModel === null ? undefined : findUniqueModel(fallbackModel);
    if (fallbackModel !== null && fallbackModelEntry === undefined) {
      return {
        kind: "error",
        message: `otherside: invalid --fallback-model "${fallbackModel}" (model not found or provider is ambiguous)`,
        code: 1,
      };
    }
    const fallbackRoute =
      fallbackModelEntry === undefined
        ? null
        : { provider: fallbackModelEntry.provider, model: fallbackModelEntry.id };
    const resumeSessionId = optionValue(argv, "--resume");
    const resumeLatest = argv.includes("-c") || argv.includes("--continue");
    const addDirs = optionValues(argv, "--add-dir");
    const mcpConfigs = mcpConfigValues(argv);
    const mcpConfigError = validateInlineMcpConfig(mcpConfigs);
    if (mcpConfigError !== null) return { kind: "error", message: mcpConfigError, code: 1 };
    const agentsJson = optionValue(argv, "--agents");
    const agentsError = validateAgentsJson(agentsJson);
    if (agentsError !== null) return { kind: "error", message: agentsError, code: 1 };
    const jsonSchemaResult = parseJsonSchemaOption(optionValue(argv, "--json-schema"));
    if (jsonSchemaResult.error !== null) {
      delete process.env.OTHERSIDE_CLI_JSON_SCHEMA;
      return { kind: "error", message: jsonSchemaResult.error, code: 1 };
    }
    if (jsonSchemaResult.schema !== null) {
      process.env.OTHERSIDE_CLI_JSON_SCHEMA = JSON.stringify(jsonSchemaResult.schema);
    } else {
      delete process.env.OTHERSIDE_CLI_JSON_SCHEMA;
    }
    return {
      kind: "print",
      prompt,
      yolo,
      permissionMode,
      outputFormat,
      verbose: argv.includes("--verbose"),
      model: optionValue(argv, "--model"),
      effort: optionValue(argv, "--effort"),
      thinkingDisplay,
      provider: optionValue(argv, "--provider"),
      resumeSessionId,
      resumeLatest,
      sessionId,
      forkSession: argv.includes("--fork-session"),
      signIn: optionValue(argv, "--sign-in"),
      addDirs,
      maxTurns: parsePositiveInt(optionValue(argv, "--max-turns")),
      maxBudgetUsd,
      fallbackRoute,
      systemPrompt: optionValue(argv, "--system-prompt"),
      appendSystemPrompt: optionValue(argv, "--append-system-prompt"),
      includePartialMessages: argv.includes("--include-partial-messages"),
      mcpConfigs,
      agentsJson,
      jsonSchema: jsonSchemaResult.schema,
      worktree: worktreeOption(argv),
      tmux: tmuxOption(argv),
    };
  }
  const resumeSessionId = optionValue(argv, "--resume");
  const resumeLatest = argv.includes("-c") || argv.includes("--continue");
  if (!process.stdin.isTTY && resumeSessionId === null && !resumeLatest) return { kind: "piped" };
  return {
    kind: "interactive",
    yolo,
    permissionMode,
    resumeSessionId,
    resumeLatest,
    forkSession: argv.includes("--fork-session"),
    signIn: optionValue(argv, "--sign-in"),
    model: optionValue(argv, "--model"),
    effort: optionValue(argv, "--effort"),
    thinkingDisplay,
    provider: optionValue(argv, "--provider"),
    worktree: worktreeOption(argv),
    tmux: tmuxOption(argv),
  };
}

function printFlagIndex(argv: string[]): number {
  const long = argv.indexOf("--print");
  if (long >= 0) return long;
  return argv.indexOf("-p");
}

function consumePrintPrompt(argv: string[], printIdx: number): string {
  const sepIdx = argv.indexOf("--", printIdx + 1);
  if (sepIdx >= 0) {
    return argv.slice(sepIdx + 1).join(" ");
  }
  // The prompt is every positional token — everything that is neither a flag
  // nor a value consumed by a value-flag (nor the print flag itself). Multiple
  // positionals are joined to match the prompt-join behavior.
  const printFlag = argv[printIdx];
  const positionals: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined || arg === printFlag) continue;
    if (arg.startsWith("-")) {
      if (arg === "--mcp-config") {
        while (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) i += 1;
      } else if (arg === "--worktree" || arg === "-w") {
        // Optional value: only a following non-flag token belongs to the flag.
        if (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) i += 1;
      } else if (!arg.includes("=") && PRINT_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    positionals.push(arg);
  }
  return positionals.join(" ");
}

function optionValue(argv: string[], flag: string): string | null {
  const eq = argv.find((arg) => arg.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = argv.indexOf(flag);
  if (idx < 0) return null;
  const value = argv[idx + 1];
  return value && !value.startsWith("-") ? value : null;
}

// Every occurrence of a repeatable flag (e.g. `--plugin-dir a --plugin-dir b`).
function optionValues(argv: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith(`${flag}=`)) {
      const v = arg.slice(flag.length + 1);
      if (v) out.push(v);
    } else if (arg === flag) {
      const v = argv[i + 1];
      if (v && !v.startsWith("-")) out.push(v);
    }
  }
  return out;
}

function mcpConfigValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith("--mcp-config=")) {
      const value = arg.slice("--mcp-config=".length);
      if (value) out.push(value);
    } else if (arg === "--mcp-config") {
      while (i + 1 < argv.length && !argv[i + 1]!.startsWith("-")) {
        const value = argv[++i];
        if (value) out.push(value);
      }
    }
  }
  return out;
}

function positionalAfter(argv: string[], command: string): string | null {
  const idx = argv.indexOf(command);
  if (idx < 0) return null;
  const value = argv[idx + 1];
  return value && !value.startsWith("-") ? value : null;
}

function applyCliFlagsToEnv(argv: string[]): void {
  // Mirror the launch-time safe-mode flag so dispatched sub-sessions (which
  // inherit env, not argv) stay restricted, and so env-only setups can opt in.
  if (argv.includes("--safe-mode")) process.env.OTHERSIDE_SAFE_MODE = "1";
  const settings = optionValue(argv, "--settings");
  if (settings) process.env.OTHERSIDE_FLAG_SETTINGS = settings;
  const allow = [...optionValues(argv, "--allowedTools"), ...optionValues(argv, "--allowed-tools")];
  if (allow.length > 0) process.env.OTHERSIDE_CLI_ALLOWED_TOOLS = allow.join(",");
  const deny = [
    ...optionValues(argv, "--disallowedTools"),
    ...optionValues(argv, "--disallowed-tools"),
  ];
  if (deny.length > 0) process.env.OTHERSIDE_CLI_DISALLOWED_TOOLS = deny.join(",");
  // Session-only extra plugin dirs (repeatable). Read by engine/corpus.ts.
  const pluginDirs = optionValues(argv, "--plugin-dir");
  if (pluginDirs.length > 0) process.env.OTHERSIDE_FLAG_PLUGIN_DIRS = pluginDirs.join(delimiter);
  const sessionId = optionValue(argv, "--session-id");
  if (sessionId) process.env.OTHERSIDE_CLI_SESSION_ID = sessionId;
  if (argv.includes("--fork-session")) process.env.OTHERSIDE_CLI_FORK_SESSION = "1";
  if (argv.includes("--include-partial-messages")) {
    process.env.OTHERSIDE_CLI_INCLUDE_PARTIAL_MESSAGES = "1";
  }
  const systemPrompt = optionValue(argv, "--system-prompt");
  if (systemPrompt !== null) process.env.OTHERSIDE_CLI_SYSTEM_PROMPT = systemPrompt;
  const appendSystemPrompt = optionValue(argv, "--append-system-prompt");
  if (appendSystemPrompt !== null) {
    process.env.OTHERSIDE_CLI_APPEND_SYSTEM_PROMPT = appendSystemPrompt;
  }
  const budget = optionValue(argv, "--max-budget-usd");
  if (budget !== null) process.env.OTHERSIDE_CLI_MAX_BUDGET_USD = budget;
  const fallbackModel = optionValue(argv, "--fallback-model");
  const fallbackModelEntry = fallbackModel === null ? undefined : findUniqueModel(fallbackModel);
  if (fallbackModelEntry !== undefined) {
    process.env.OTHERSIDE_CLI_FALLBACK_ROUTE = JSON.stringify({
      provider: fallbackModelEntry.provider,
      model: fallbackModelEntry.id,
    });
  }
  if (optionValue(argv, "--resume") || argv.includes("-c") || argv.includes("--continue")) {
    process.env.OTHERSIDE_CLI_RESUME_ACTIVE = "1";
  }
  const addDirs = optionValues(argv, "--add-dir");
  if (addDirs.length > 0) process.env.OTHERSIDE_CLI_ADD_DIRS = JSON.stringify(addDirs);
  const mcpConfigs = mcpConfigValues(argv);
  if (mcpConfigs.length > 0) process.env.OTHERSIDE_CLI_MCP_CONFIGS = JSON.stringify(mcpConfigs);
  const agentsJson = optionValue(argv, "--agents");
  if (agentsJson !== null) process.env.OTHERSIDE_CLI_AGENTS_JSON = agentsJson;
}
