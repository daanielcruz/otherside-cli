import { choiceField, listField, pairsField, textField } from "@/engine/extensions/fields.ts";
import { ExtRefusal, fieldRefusal } from "@/engine/extensions/refusal.ts";
import type { ExtField, ExtForm, ExtInput, ExtPairValue } from "@/engine/extensions/types.ts";
import { splitArguments } from "@/engine/skills/arguments.ts";
import { MCP_CONFIG_SCOPES, type WritableMcpScope } from "@/kernel/mcp/config.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { addConfiguration, type McpAddCommand, stringOption } from "@/kernel/mcp/server-flags.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { mcpScopeDeclaration } from "./declaration.ts";

export const MCP_ADD_ACTIONS = ["add", "add_json", "add_command"] as const;
export type McpAddAction = (typeof MCP_ADD_ACTIONS)[number];

/**
 * Reads the words of an `mcp add` or `mcp add-json` command as the command line does. Throws
 * with the command line's own sentence when it would refuse them.
 */
export type McpCommandParser = (words: string[]) => McpAddCommand;

/** One server an add would store: its entry as written and its definition as validated. */
export interface McpAddition {
  name: string;
  entry: unknown;
}

export interface McpAddPlan {
  scope: WritableMcpScope;
  additions: McpAddition[];
  /** A client secret to keep with the sign-in, never in the file. */
  clientSecret?: { name: string; clientId: string; secret: string };
  /** Warnings the command line would print for the pasted command. */
  commandWarnings: string[];
  /** Which field a refusal about a server's name or definition belongs to. */
  nameField: string;
  definitionField: string;
}

const REMOTE = { field: "transport", equals: ["http", "sse"] } as const;
const LOCAL_COMMAND = { field: "transport", equals: "stdio" } as const;

const ADD_FIELDS = {
  name: {
    id: "name",
    label: "Name",
    kind: "text",
    optional: false,
    help: "Letters, digits, - and _.",
  },
  transport: {
    id: "transport",
    label: "Type",
    kind: "choice",
    optional: false,
    default: "stdio",
    options: [
      { value: "stdio", label: "Local command" },
      { value: "http", label: "Remote (HTTP)" },
      { value: "sse", label: "Remote (SSE)" },
    ],
  },
  command: {
    id: "command",
    label: "Command",
    kind: "text",
    optional: false,
    visibleWhen: LOCAL_COMMAND,
  },
  args: {
    id: "args",
    label: "Arguments",
    kind: "list",
    optional: true,
    visibleWhen: LOCAL_COMMAND,
  },
  env: {
    id: "env",
    label: "Environment",
    kind: "pairs",
    optional: true,
    secretValues: true,
    visibleWhen: LOCAL_COMMAND,
  },
  cwd: {
    id: "cwd",
    label: "Working directory",
    kind: "text",
    optional: true,
    visibleWhen: LOCAL_COMMAND,
  },
  url: { id: "url", label: "Address", kind: "text", optional: false, visibleWhen: REMOTE },
  headers: {
    id: "headers",
    label: "Headers",
    kind: "pairs",
    optional: true,
    secretValues: true,
    visibleWhen: REMOTE,
  },
  oauthClientId: {
    id: "oauthClientId",
    label: "OAuth client id",
    kind: "text",
    optional: true,
    help: "Only if the server requires a client you registered.",
    visibleWhen: REMOTE,
  },
  oauthClientSecret: {
    id: "oauthClientSecret",
    label: "OAuth client secret",
    kind: "secret",
    optional: true,
    visibleWhen: REMOTE,
  },
  oauthCallbackPort: {
    id: "oauthCallbackPort",
    label: "OAuth callback port",
    kind: "text",
    optional: true,
    visibleWhen: REMOTE,
  },
  oauthScopes: {
    id: "oauthScopes",
    label: "OAuth scopes",
    kind: "text",
    optional: true,
    visibleWhen: REMOTE,
  },
  timeout: { id: "timeout", label: "Call time limit (ms)", kind: "text", optional: true },
  json: {
    id: "json",
    label: "Configuration",
    kind: "multiline",
    optional: false,
    help: "Paste a server definition or a whole `mcpServers` block.",
  },
  jsonName: {
    id: "name",
    label: "Name",
    kind: "text",
    optional: true,
    help: "Needed only when the pasted text is one server without a name.",
  },
  pastedCommand: {
    id: "command",
    label: "Command",
    kind: "text",
    optional: false,
    placeholder: "claude mcp add --transport http docs https://example.com/mcp",
  },
  commandName: {
    id: "name",
    label: "Name",
    kind: "text",
    optional: true,
    help: "Needed only when the command does not name the server.",
  },
} as const satisfies Record<string, ExtField>;

function scopeField(directory: string | undefined): ExtField {
  const scopes: WritableMcpScope[] =
    directory === undefined ? ["user"] : ["local", "project", "user"];
  return {
    id: "scope",
    label: "Where",
    kind: "choice",
    optional: false,
    default: directory === undefined ? "user" : "local",
    options: scopes.map((scope) => {
      const { label, description } = mcpScopeDeclaration(scope);
      return { value: scope, label, description };
    }),
  };
}

/** The fields that describe one server's definition, as the add and edit forms ask for it. */
export function definitionFields(): ExtField[] {
  return [
    ADD_FIELDS.transport,
    ADD_FIELDS.command,
    ADD_FIELDS.args,
    ADD_FIELDS.env,
    ADD_FIELDS.cwd,
    ADD_FIELDS.url,
    ADD_FIELDS.headers,
    ADD_FIELDS.oauthClientId,
    ADD_FIELDS.oauthClientSecret,
    ADD_FIELDS.oauthCallbackPort,
    ADD_FIELDS.oauthScopes,
    ADD_FIELDS.timeout,
  ];
}

export function addForm(action: McpAddAction, directory: string | undefined): ExtForm {
  const scope = scopeField(directory);
  if (action === "add_json")
    return {
      title: "Paste configuration",
      submitLabel: "Continue",
      fields: [scope, ADD_FIELDS.json, ADD_FIELDS.jsonName],
    };
  if (action === "add_command")
    return {
      title: "Paste a command",
      submitLabel: "Continue",
      fields: [scope, ADD_FIELDS.pastedCommand, ADD_FIELDS.commandName],
    };
  return {
    title: "Add server",
    submitLabel: "Continue",
    fields: [scope, ADD_FIELDS.name, ...definitionFields()],
  };
}

const SCOPE_VALUES: ExtField = {
  id: "scope",
  label: "Where",
  kind: "choice",
  optional: true,
  options: MCP_CONFIG_SCOPES.map((value) => ({ value, label: mcpScopeDeclaration(value).label })),
};

/** The scope chosen, or written in the pasted command; refused when it needs a directory not given. */
function chosenScope(
  input: ExtInput | undefined,
  directory: string | undefined,
  written?: string,
): WritableMcpScope {
  const value = written ?? choiceField(input, SCOPE_VALUES) ?? (directory ? "local" : "user");
  const scope = MCP_CONFIG_SCOPES.find((candidate) => candidate === value) ?? "user";
  if (directory === undefined && scope !== "user")
    throw new ExtRefusal(
      "needs_directory",
      `Choose a project folder to add a server to its ${mcpScopeDeclaration(scope).label} scope.`,
    );
  return scope;
}

function pairValues(field: ExtField, pairs: ExtPairValue[]): Record<string, string> | undefined {
  if (pairs.length === 0) return undefined;
  return Object.fromEntries(
    pairs.map((pair) => {
      if (!("value" in pair))
        throw fieldRefusal(field.id, `${field.label}: ${pair.key} has no stored value to keep.`);
      return [pair.key, pair.value];
    }),
  );
}

function wholeNumber(field: ExtField, text: string | undefined, max: number, sentence: string) {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) throw fieldRefusal(field.id, sentence);
  return value;
}

/** What a pairs field writes: its pairs as name and value, or nothing when it has none. */
export type PairsReader = (
  field: ExtField,
  pairs: ExtPairValue[],
) => Record<string, string> | undefined;

/** One server's definition as the form's fields describe it, before it is validated. */
export interface FormDefinition {
  entry: Record<string, unknown>;
  /** A client secret to keep with the sign-in, never in the file. */
  client?: { clientId: string; secret: string };
  definitionField: "command" | "url";
}

/** Reads the definition fields; `readPairs` decides what each pairs field writes. */
export function formDefinition(
  input: ExtInput | undefined,
  readPairs: PairsReader,
): FormDefinition {
  const transport = choiceField(input, ADD_FIELDS.transport)!;
  const timeout = wholeNumber(
    ADD_FIELDS.timeout,
    textField(input, ADD_FIELDS.timeout),
    Number.MAX_SAFE_INTEGER,
    "Call time limit (ms) must be a whole number of milliseconds.",
  );
  const timing = timeout === undefined ? {} : { timeout };
  if (transport === "stdio") {
    const env = readPairs(ADD_FIELDS.env, pairsField(input, ADD_FIELDS.env));
    const cwd = textField(input, ADD_FIELDS.cwd);
    const entry = {
      type: "stdio",
      command: textField(input, ADD_FIELDS.command)!,
      args: listField(input, ADD_FIELDS.args),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      ...timing,
    };
    return { entry, definitionField: "command" };
  }
  const url = textField(input, ADD_FIELDS.url)!;
  if (!/^https?:\/\//i.test(url))
    throw fieldRefusal("url", "Enter an address that starts with http:// or https://.");
  const headers = readPairs(ADD_FIELDS.headers, pairsField(input, ADD_FIELDS.headers));
  const clientId = textField(input, ADD_FIELDS.oauthClientId);
  const secret = textField(input, ADD_FIELDS.oauthClientSecret);
  if (secret && !clientId)
    throw fieldRefusal(
      "oauthClientSecret",
      "A client secret needs the OAuth client id it belongs to.",
    );
  const callbackPort = wholeNumber(
    ADD_FIELDS.oauthCallbackPort,
    textField(input, ADD_FIELDS.oauthCallbackPort),
    65535,
    "OAuth callback port must be a whole number from 1 to 65535.",
  );
  const scopes = textField(input, ADD_FIELDS.oauthScopes);
  const entry = {
    type: transport,
    url,
    ...(headers ? { headers } : {}),
    ...(clientId || callbackPort
      ? { oauth: { ...(clientId ? { clientId } : {}), ...(callbackPort ? { callbackPort } : {}) } }
      : {}),
    ...(scopes ? { oauthScopes: scopes } : {}),
    ...timing,
  };
  return {
    entry,
    ...(secret && clientId ? { client: { clientId, secret } } : {}),
    definitionField: "url",
  };
}

function formPlan(input: ExtInput | undefined, directory: string | undefined): McpAddPlan {
  const scope = chosenScope(input, directory);
  const name = textField(input, ADD_FIELDS.name)!;
  const { entry, client, definitionField } = formDefinition(input, pairValues);
  return {
    scope,
    additions: [{ name, entry }],
    ...(client ? { clientSecret: { name, ...client } } : {}),
    commandWarnings: [],
    nameField: "name",
    definitionField,
  };
}

/** A pasted `mcpServers` block, a name-to-definition map, or one definition, in that order. */
function pastedServers(
  parsed: unknown,
  name: string | undefined,
): { additions: McpAddition[]; namedByField: boolean } {
  if (!isRecord(parsed))
    throw fieldRefusal("json", "Paste a JSON object: a server definition or an mcpServers block.");
  const values = Object.values(parsed);
  const map = isRecord(parsed.mcpServers)
    ? parsed.mcpServers
    : values.length > 0 && values.every(isRecord)
      ? parsed
      : undefined;
  if (map) {
    const additions = Object.entries(map).map(([key, entry]) => ({ name: key, entry }));
    if (additions.length === 0) throw fieldRefusal("json", "The pasted text names no server.");
    return { additions, namedByField: false };
  }
  if (!name)
    throw fieldRefusal("name", "Name the server: the pasted text is one server without a name.");
  return { additions: [{ name, entry: parsed }], namedByField: true };
}

function jsonPlan(input: ExtInput | undefined, directory: string | undefined): McpAddPlan {
  const scope = chosenScope(input, directory);
  const text = textField(input, ADD_FIELDS.json)!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw fieldRefusal("json", `The text is not valid JSON: ${(error as Error).message}`);
  }
  const { additions, namedByField } = pastedServers(parsed, textField(input, ADD_FIELDS.jsonName));
  return {
    scope,
    additions,
    commandWarnings: [],
    nameField: namedByField ? "name" : "json",
    definitionField: "json",
  };
}

/** Where `mcp add` or `mcp add-json` starts in the pasted words, after one optional client word. */
function mcpCommandStart(words: string[]): number {
  for (const index of [0, 1])
    if (words[index] === "mcp" && (words[index + 1] === "add" || words[index + 1] === "add-json"))
      return index;
  return -1;
}

/** Whether the pasted command names its scope; the parser fills in its default when it does not. */
function writesScope(words: string[]): boolean {
  const end = words.indexOf("--");
  return (end === -1 ? words : words.slice(0, end)).some((word) =>
    /^(?:-s.*|--scope(?:=.*)?)$/.test(word),
  );
}

function commandPlan(
  input: ExtInput | undefined,
  directory: string | undefined,
  parse: McpCommandParser,
): McpAddPlan {
  const text = textField(input, ADD_FIELDS.pastedCommand)!;
  const named = textField(input, ADD_FIELDS.commandName);
  const words = splitArguments(text);
  const start = mcpCommandStart(words);
  if (start === -1) {
    const scope = chosenScope(input, directory);
    if (!named) throw fieldRefusal("name", "Name the server: the command does not name it.");
    const [command = "", ...args] = words;
    return {
      scope,
      additions: [{ name: named, entry: { type: "stdio", command, args } }],
      commandWarnings: [],
      nameField: "name",
      definitionField: "command",
    };
  }
  let command: McpAddCommand;
  try {
    command = parse(words.slice(start));
  } catch (error) {
    throw fieldRefusal("command", (error as Error).message);
  }
  if (command.options.clientSecret)
    throw fieldRefusal(
      "command",
      "Paste the command without --client-secret, then add the secret with Add server.",
    );
  const scope = chosenScope(
    input,
    directory,
    writesScope(words) ? stringOption(command, "scope") : undefined,
  );
  let built: { config: McpServerConfig; entry: unknown; warnings: string[] };
  try {
    built = addConfiguration(command);
  } catch (error) {
    throw fieldRefusal("command", (error as Error).message);
  }
  return {
    scope,
    additions: [{ name: command.positionals[0]!, entry: built.entry }],
    commandWarnings: built.warnings.map((warning) => warning.trim()),
    nameField: "command",
    definitionField: "command",
  };
}

export function addPlan(
  action: McpAddAction,
  input: ExtInput | undefined,
  directory: string | undefined,
  parse: McpCommandParser,
): McpAddPlan {
  if (action === "add_json") return jsonPlan(input, directory);
  if (action === "add_command") return commandPlan(input, directory, parse);
  return formPlan(input, directory);
}
