import { maskMcpUrl } from "@/kernel/mcp/display.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { validateMcpServerConfig } from "@/kernel/mcp/server-config.ts";

/** A parsed `mcp add` or `mcp add-json` command: the words and options the command line gave it. */
export interface McpAddCommand {
  action: string;
  positionals: string[];
  options: Record<string, string | boolean | string[]>;
}

export function stringOption(command: McpAddCommand, key: string): string | undefined {
  const value = command.options[key];
  return typeof value === "string" ? value : undefined;
}

function listOption(command: McpAddCommand, key: string): string[] {
  const value = command.options[key];
  return Array.isArray(value) ? value : [];
}

function parseEnvironment(values: string[]): Record<string, string> {
  return Object.fromEntries(
    values.map((value) => {
      const separator = value.indexOf("=");
      if (separator < 1)
        throw new Error(
          "Invalid environment variable format, environment variables should be added as: -e KEY1=value1 -e KEY2=value2",
        );
      return [value.slice(0, separator), value.slice(separator + 1)];
    }),
  );
}

function parseHeaders(values: string[]): Record<string, string> {
  return Object.fromEntries(
    values.map((value) => {
      const separator = value.indexOf(":");
      if (separator < 0)
        throw new Error('Invalid header format. Expected format: "Header-Name: value"');
      const name = value.slice(0, separator).trim();
      if (!name) throw new Error("Invalid header. Header name cannot be empty.");
      return [name, value.slice(separator + 1).trim()];
    }),
  );
}

/** A built definition, with the warnings the command line prints before adding it. */
export interface McpAddConfiguration {
  config: McpServerConfig;
  /** The entry as given: the pasted JSON for `add-json`, else the definition built from the flags. */
  entry: unknown;
  /** Each as printed, line breaks included. */
  warnings: string[];
}

export function addConfiguration(command: McpAddCommand): McpAddConfiguration {
  const warnings: string[] = [];
  if (command.action === "add-json") {
    let raw: unknown;
    try {
      raw = JSON.parse(command.positionals[1]!);
    } catch {
      throw new Error("Invalid configuration: invalid JSON");
    }
    return { config: validateMcpServerConfig(raw), entry: raw, warnings };
  }
  const transport = stringOption(command, "transport") ?? "stdio";
  const target = command.positionals[1]!;
  if (transport === "stdio") {
    if (command.options.clientId || command.options.clientSecret || command.options.callbackPort) {
      warnings.push(
        "Warning: --client-id, --client-secret, and --callback-port are only supported for HTTP/SSE transports and will be ignored for stdio.\n",
      );
    }
    if (!command.options.transport && /^(?:https?:\/\/|localhost)|\/(?:sse|mcp)$/.test(target)) {
      const display = maskMcpUrl(target);
      warnings.push(
        `\nWarning: The command "${display}" looks like a URL, but is being interpreted as a stdio server as --transport was not specified.\nIf this is an HTTP server, use: otherside mcp add --transport http ${command.positionals[0]} ${display}\nIf this is an SSE server, use: otherside mcp add --transport sse ${command.positionals[0]} ${display}\n`,
      );
    }
    const config = validateMcpServerConfig({
      type: "stdio",
      command: target,
      args: command.positionals.slice(2),
      env: parseEnvironment(listOption(command, "env")),
    });
    return { config, entry: config, warnings };
  }
  const callback = stringOption(command, "callbackPort");
  const callbackPort = callback === undefined ? undefined : Number(callback);
  if (
    callbackPort !== undefined &&
    (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535)
  ) {
    throw new Error("Error: --callback-port must be an integer in [1, 65535]");
  }
  const clientId = stringOption(command, "clientId");
  const config = validateMcpServerConfig({
    type: transport,
    url: target,
    ...(command.options.header ? { headers: parseHeaders(listOption(command, "header")) } : {}),
    ...(clientId || callbackPort
      ? { oauth: { ...(clientId ? { clientId } : {}), ...(callbackPort ? { callbackPort } : {}) } }
      : {}),
  });
  return { config, entry: config, warnings };
}
