import type { ConfirmationContent } from "@/engine/extensions/confirmations.ts";
import type { ExtRun } from "@/engine/extensions/types.ts";
import type { WritableMcpScope } from "@/kernel/mcp/config.ts";
import { maskMcpUrl } from "@/kernel/mcp/display.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { displayMcpServerName } from "@/kernel/mcp/protocol/wire-name.ts";
import { unsetServerVariables } from "@/kernel/mcp/server-config.ts";
import { mcpScopeDeclaration } from "./declaration.ts";
import { commandLine } from "./rows.ts";
import type { McpServerInventory } from "./servers.ts";

/** Lowest to highest: a name defined in a later scope is the one sessions use. */
const PRECEDENCE: readonly WritableMcpScope[] = ["user", "project", "local"];

export function serverRun(config: McpServerConfig): ExtRun {
  return config.type === "stdio"
    ? {
        kind: "command",
        label: "Runs this command when a conversation starts",
        text: commandLine(config),
      }
    : { kind: "address", label: "Connects to this address", text: maskMcpUrl(config.url) };
}

function runsWhere(directory: string | undefined, several: boolean): string {
  const where = directory === undefined ? "every project" : directory;
  return several
    ? `Conversations in ${where} will start these servers and can use their tools.`
    : `Conversations in ${where} will start this server and can use its tools.`;
}

function storedValues(config: McpServerConfig): string[] {
  return Object.values((config.type === "stdio" ? config.env : config.headers) ?? {});
}

/** A value written as text rather than read from the environment through `${NAME}`. */
function isLiteral(value: string): boolean {
  return value.replace(/\$\{[^}]+\}/g, "").trim().length > 0;
}

function unsetWarnings(configs: readonly McpServerConfig[]): string[] {
  const names = [...new Set(configs.flatMap(unsetServerVariables))];
  return names.map((name) => `\${${name}} is not set in the agent's environment.`);
}

export interface PlannedServer {
  name: string;
  config: McpServerConfig;
}

const LITERAL_IN_PROJECT =
  "This value will be written as text into a file that is usually committed. Use ${NAME} to read it from the environment instead.";

/** A server of the same name in a scope above this one, whose definition sessions use instead. */
function overriddenWarnings(
  scope: WritableMcpScope,
  names: readonly string[],
  inventory: McpServerInventory,
): string[] {
  const higher = PRECEDENCE.slice(PRECEDENCE.indexOf(scope) + 1);
  return names.flatMap((name) => {
    const winner = inventory.entries.findLast(
      (entry) => entry.name === name && entry.config && entry.scope !== "plugin",
    );
    return winner && winner.scope !== "plugin" && higher.includes(winner.scope)
      ? [
          `A server named "${name}" in ${mcpScopeDeclaration(winner.scope).label} will be used instead of this one.`,
        ]
      : [];
  });
}

export function addConfirmation(input: {
  scope: WritableMcpScope;
  directory: string | undefined;
  servers: readonly PlannedServer[];
  inventory: McpServerInventory;
  commandWarnings: readonly string[];
}): ConfirmationContent {
  const { scope, directory, servers, inventory } = input;
  const several = servers.length > 1;
  const warnings = [...input.commandWarnings];
  if (scope === "project" && servers.some(({ config }) => storedValues(config).some(isLiteral)))
    warnings.push(LITERAL_IN_PROJECT);
  warnings.push(...unsetWarnings(servers.map(({ config }) => config)));
  warnings.push(
    ...overriddenWarnings(
      scope,
      servers.map(({ name }) => name),
      inventory,
    ),
  );
  const name = servers[0]?.name ?? "";
  return {
    title: several ? `Add ${servers.length} servers?` : `Add the server "${name}"?`,
    effect: "execute",
    summary: runsWhere(directory, several),
    runs: servers.map(({ config }) => serverRun(config)),
    warnings,
    confirmLabel: several ? "Add servers" : "Add server",
    danger: false,
  };
}

export function editConfirmation(input: {
  scope: WritableMcpScope;
  directory: string | undefined;
  server: PlannedServer;
  /** Values typed into the form; those kept from the file are already there. */
  typedValues: readonly string[];
  inventory: McpServerInventory;
}): ConfirmationContent {
  const { scope, server } = input;
  return {
    title: `Change the server "${displayMcpServerName(server.name)}"?`,
    effect: "execute",
    summary: runsWhere(input.directory, false),
    runs: [serverRun(server.config)],
    warnings: [
      ...(scope === "project" && input.typedValues.some(isLiteral) ? [LITERAL_IN_PROJECT] : []),
      ...unsetWarnings([server.config]),
      ...overriddenWarnings(scope, [server.name], input.inventory),
    ],
    confirmLabel: "Save changes",
    danger: false,
  };
}

export function useConfirmation(input: {
  action: "approve" | "enable";
  name: string;
  config: McpServerConfig;
  directory: string | undefined;
}): ConfirmationContent {
  const title = displayMcpServerName(input.name);
  const approve = input.action === "approve";
  return {
    title: approve ? `Use the server "${title}" from this project?` : `Enable "${title}"?`,
    effect: "execute",
    summary: runsWhere(input.directory, false),
    runs: [serverRun(input.config)],
    warnings: [
      ...(approve ? ["This command comes from the repository, not from you."] : []),
      ...unsetWarnings([input.config]),
    ],
    confirmLabel: approve ? "Use server" : "Enable",
    danger: false,
  };
}

export function removeConfirmation(name: string, location: string): ConfirmationContent {
  return {
    title: `Remove "${displayMcpServerName(name)}"?`,
    effect: "change",
    summary: `Its definition is deleted from ${location}.`,
    runs: [],
    warnings: ["Open conversations keep the server until they are reloaded."],
    confirmLabel: "Remove",
    danger: true,
  };
}

export function resetConfirmation(directory: string): ConfirmationContent {
  return {
    title: "Reset approvals?",
    effect: "change",
    summary: `The approvals and rejections of ${directory}'s .mcp.json servers kept for this checkout are deleted.`,
    runs: [],
    warnings: [],
    confirmLabel: "Reset approvals",
    danger: true,
  };
}
