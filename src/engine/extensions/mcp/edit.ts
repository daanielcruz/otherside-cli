import { fieldRefusal } from "@/engine/extensions/refusal.ts";
import type { ExtField, ExtForm, ExtInput } from "@/engine/extensions/types.ts";
import { maskMcpConfig } from "@/kernel/mcp/display.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { displayMcpServerName } from "@/kernel/mcp/protocol/wire-name.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { definitionFields, formDefinition, type PairsReader } from "./add.ts";
import { keptAsWritten, storedPairs } from "./detail.ts";
import { mcpSourceLabel } from "./rows.ts";
import type { McpServerEntry } from "./servers.ts";

/** A changed definition as it will be written, and what the change needs besides the file. */
export interface McpEditPlan {
  entry: Record<string, unknown>;
  /** A client secret to keep with the sign-in, never in the file. */
  clientSecret?: { name: string; clientId: string; secret: string };
  /** Values typed into the form, as opposed to stored ones kept. */
  typedValues: string[];
  definitionField: "command" | "url";
}

const OAUTH_FIELD_KEYS = ["clientId", "callbackPort"];

function storedValues(config: McpServerConfig, field: ExtField): Record<string, string> {
  if (field.id === "env") return (config.type === "stdio" ? config.env : undefined) ?? {};
  return (config.type === "stdio" ? undefined : config.headers) ?? {};
}

function hiddenHelp(hidden: boolean, help: string): { help?: string } {
  return hidden ? { help } : {};
}

/**
 * The edit form's defaults: the stored definition, masked where it is shown masked elsewhere.
 * Scopes are read as written: the definition also takes them from keys the form has no field for.
 */
function defaults(
  config: McpServerConfig,
  raw: Record<string, unknown>,
): Record<string, Partial<ExtField>> {
  const shown = maskMcpConfig(config);
  const timeout =
    config.timeout === undefined ? {} : { timeout: { default: String(config.timeout) } };
  if (config.type === "stdio" && shown.type === "stdio")
    return {
      transport: { default: "stdio" },
      command: {
        default: shown.command,
        ...hiddenHelp(
          shown.command !== config.command,
          "Its hidden part is kept while the command is left as shown.",
        ),
      },
      args: {
        default: shown.args,
        ...hiddenHelp(
          shown.args.some((argument, index) => argument !== config.args[index]),
          "Hidden values are kept while the arguments are left as shown.",
        ),
      },
      env: { default: storedPairs(config.env) ?? [] },
      ...(config.cwd ? { cwd: { default: config.cwd } } : {}),
      ...timeout,
    };
  const remote = config.type !== "stdio" && shown.type !== "stdio" ? config : undefined;
  const callbackPort = remote?.oauth?.callbackPort;
  return {
    transport: { default: config.type },
    url: {
      default: shown.type === "stdio" ? "" : shown.url,
      ...hiddenHelp(
        shown.type !== "stdio" && shown.url !== remote?.url,
        "Its hidden part is kept while the address is left as shown.",
      ),
    },
    headers: { default: storedPairs(remote?.headers) ?? [] },
    ...(remote?.oauth?.clientId ? { oauthClientId: { default: remote.oauth.clientId } } : {}),
    ...(callbackPort ? { oauthCallbackPort: { default: String(callbackPort) } } : {}),
    ...(typeof raw.oauthScopes === "string" ? { oauthScopes: { default: raw.oauthScopes } } : {}),
    ...timeout,
  };
}

/** The add form without where and name, filled from the stored definition. */
export function editForm(entry: McpServerEntry, revision: string): ExtForm {
  const config = entry.config!;
  const filled = defaults(config, isRecord(entry.raw) ? entry.raw : {});
  return {
    title: "Edit server",
    description: `${displayMcpServerName(entry.name)} (${mcpSourceLabel(entry)})`,
    submitLabel: "Continue",
    fields: definitionFields().map((field) => ({ ...field, ...filled[field.id] })),
    revision,
  };
}

/** The values the form showed in place of stored ones, left as shown, become the stored ones again. */
function restoreShown(entry: Record<string, unknown>, config: McpServerConfig): void {
  const shown = maskMcpConfig(config);
  if (config.type === "stdio" && shown.type === "stdio" && entry.type === "stdio") {
    if (entry.command === shown.command) entry.command = config.command;
    const args = entry.args as string[];
    if (args.length === shown.args.length && args.every((arg, index) => arg === shown.args[index]))
      entry.args = config.args;
    else {
      const hidden = new Set(shown.args.filter((arg, index) => arg !== config.args[index]));
      if (args.some((arg) => hidden.has(arg)))
        throw fieldRefusal(
          "args",
          "Arguments: a hidden value cannot be saved as shown. Type it again, or leave the arguments as they were.",
        );
    }
    return;
  }
  if (config.type !== "stdio" && shown.type !== "stdio" && entry.url === shown.url)
    entry.url = config.url;
}

/**
 * The definition the submitted form describes, written over the stored entry: keys this agent has
 * no field for stay as written, a stored pair marked to keep keeps its value, a stored pair left out
 * is removed.
 */
export function editPlan(entry: McpServerEntry, input: ExtInput): McpEditPlan {
  const config = entry.config!;
  const typedValues: string[] = [];
  const readPairs: PairsReader = (field, pairs) => {
    if (pairs.length === 0) return undefined;
    const stored = storedValues(config, field);
    return Object.fromEntries(
      pairs.map((pair) => {
        if (!("value" in pair)) {
          if (!Object.hasOwn(stored, pair.key))
            throw fieldRefusal(
              field.id,
              `${field.label}: ${pair.key} has no stored value to keep.`,
            );
          return [pair.key, stored[pair.key]!];
        }
        if (pair.value === "")
          throw fieldRefusal(field.id, `${field.label}: ${pair.key} needs a value.`);
        typedValues.push(pair.value);
        return [pair.key, pair.value];
      }),
    );
  };
  const { entry: written, client, definitionField } = formDefinition(input, readPairs);
  restoreShown(written, config);
  const raw = isRecord(entry.raw) ? entry.raw : {};
  for (const key of keptAsWritten(entry)) written[key] = raw[key];
  if (written.type !== "stdio" && isRecord(raw.oauth)) {
    const kept = Object.entries(raw.oauth).filter(([key]) => !OAUTH_FIELD_KEYS.includes(key));
    const oauth = {
      ...Object.fromEntries(kept),
      ...(isRecord(written.oauth) ? written.oauth : {}),
    };
    if (Object.keys(oauth).length > 0) written.oauth = oauth;
  }
  return {
    entry: written,
    ...(client ? { clientSecret: { name: entry.name, ...client } } : {}),
    typedValues,
    definitionField,
  };
}
