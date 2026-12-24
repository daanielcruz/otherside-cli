import { z } from "zod";
import type { McpServerConfig, McpServerSpec } from "@/kernel/mcp/protocol/types.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const stringMap = z.record(z.string(), z.string());
const timeout = z.number().int().positive().optional();
const oauth = z.object({
  clientId: z.string().optional(),
  callbackPort: z.number().int().min(1).max(65535).optional(),
  scope: z.string().optional(),
  scopes: z.string().optional(),
});
const remoteFields = {
  url: z.string().min(1),
  headers: stringMap.optional(),
  oauth: oauth.optional(),
  oauthScopes: z.string().optional(),
  timeout,
};
const serverSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("stdio"),
    command: z.string().min(1, "Command cannot be empty"),
    args: z.array(z.string()).default([]),
    env: stringMap.optional(),
    cwd: z.string().optional(),
    timeout,
  }),
  z.object({ type: z.literal("http"), ...remoteFields }),
  z.object({ type: z.literal("sse"), ...remoteFields }),
  z.object({ type: z.literal("ws"), ...remoteFields }),
]);

/** The same normalized configuration is persisted and handed to every transport. */
export function validateMcpServerConfig(raw: unknown): McpServerConfig {
  const normalized = isRecord(raw)
    ? {
        ...raw,
        type:
          raw.type === "streamable-http"
            ? "http"
            : (raw.type ?? (typeof raw.command === "string" ? "stdio" : "http")),
      }
    : raw;
  const result = serverSchema.safeParse(normalized);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid configuration: ${issues.join(", ")}`);
  }
  const config = result.data;
  const timing = config.timeout === undefined ? {} : { timeout: config.timeout };
  if (config.type === "stdio") {
    return {
      type: config.type,
      command: config.command,
      args: config.args,
      ...timing,
      ...(config.env === undefined ? {} : { env: config.env }),
      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
    };
  }
  const scopes = config.oauth?.scopes ?? config.oauth?.scope ?? config.oauthScopes;
  const authorization =
    config.oauth === undefined
      ? undefined
      : {
          ...(config.oauth.clientId === undefined ? {} : { clientId: config.oauth.clientId }),
          ...(config.oauth.callbackPort === undefined
            ? {}
            : { callbackPort: config.oauth.callbackPort }),
          ...(config.oauth.scope === undefined ? {} : { scope: config.oauth.scope }),
          ...(config.oauth.scopes === undefined ? {} : { scopes: config.oauth.scopes }),
        };
  return {
    type: config.type,
    url: config.url,
    ...timing,
    ...(config.headers === undefined ? {} : { headers: config.headers }),
    ...(authorization === undefined ? {} : { oauth: authorization }),
    ...(scopes === undefined ? {} : { oauthScopes: scopes }),
  };
}

export function parseServer(name: string, raw: unknown): McpServerConfig | null {
  try {
    return validateMcpServerConfig(raw);
  } catch {
    process.stderr.write(`mcp: server "${name}" has an invalid configuration — skipped\n`);
    return null;
  }
}

export function parseMcpServerSpec(raw: string): McpServerSpec | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith("{")) return trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const entry = Object.entries(parsed)[0];
  if (!entry || Object.keys(parsed).length !== 1) return null;
  const [name, rawConfig] = entry;
  const config = parseServer(name, rawConfig);
  return config ? { [name]: config } : null;
}

const ENVIRONMENT_REFERENCE = /\$\{([^}]+)\}/g;

/** A `${NAME}` or `${NAME:-fallback}` reference, as written in a server's definition. */
export interface EnvironmentReference {
  name: string;
  fallback?: string;
}

function parseReference(expression: string): EnvironmentReference {
  const separator = expression.indexOf(":-");
  if (separator === -1) return { name: expression };
  return { name: expression.slice(0, separator), fallback: expression.slice(separator + 2) };
}

export function environmentReferences(value: string): EnvironmentReference[] {
  return [...value.matchAll(ENVIRONMENT_REFERENCE)].map(([, expression = ""]) =>
    parseReference(expression),
  );
}

function expandEnvironmentValue(value: string): string {
  return value.replace(ENVIRONMENT_REFERENCE, (match, expression: string) => {
    const { name, fallback } = parseReference(expression);
    return process.env[name] ?? fallback ?? match;
  });
}

/** Every value of a definition that is expanded when the server starts. */
function expandedValues(server: McpServerConfig): string[] {
  if (server.type === "stdio")
    return [server.command, ...server.args, server.cwd ?? "", ...Object.values(server.env ?? {})];
  return [
    server.url,
    server.oauthScopes ?? "",
    server.oauth?.clientId ?? "",
    server.oauth?.scope ?? "",
    server.oauth?.scopes ?? "",
    ...Object.values(server.headers ?? {}),
  ];
}

/** The variables a definition refers to that the environment does not set and no fallback covers. */
export function unsetServerVariables(server: McpServerConfig): string[] {
  const unset = expandedValues(server)
    .flatMap(environmentReferences)
    .filter(
      (reference) => reference.fallback === undefined && process.env[reference.name] === undefined,
    )
    .map((reference) => reference.name);
  return [...new Set(unset)];
}

const expandedConfigurations = new WeakSet<McpServerConfig>();

export function expandServerEnvironment(server: McpServerConfig): McpServerConfig {
  if (expandedConfigurations.has(server)) return server;
  const expanded = expandRawServerEnvironment(server);
  expandedConfigurations.add(expanded);
  return expanded;
}

function expandRawServerEnvironment(server: McpServerConfig): McpServerConfig {
  if (server.type === "stdio") {
    return {
      ...server,
      command: expandEnvironmentValue(server.command),
      args: server.args.map(expandEnvironmentValue),
      ...(server.cwd ? { cwd: expandEnvironmentValue(server.cwd) } : {}),
      ...(server.env
        ? {
            env: Object.fromEntries(
              Object.entries(server.env).map(([key, value]) => [
                key,
                expandEnvironmentValue(value),
              ]),
            ),
          }
        : {}),
    };
  }
  return {
    ...server,
    url: expandEnvironmentValue(server.url),
    ...(server.oauthScopes ? { oauthScopes: expandEnvironmentValue(server.oauthScopes) } : {}),
    ...(server.oauth
      ? {
          oauth: {
            ...server.oauth,
            ...(server.oauth.clientId
              ? { clientId: expandEnvironmentValue(server.oauth.clientId) }
              : {}),
            ...(server.oauth.scope ? { scope: expandEnvironmentValue(server.oauth.scope) } : {}),
            ...(server.oauth.scopes ? { scopes: expandEnvironmentValue(server.oauth.scopes) } : {}),
          },
        }
      : {}),
    ...(server.headers
      ? {
          headers: Object.fromEntries(
            Object.entries(server.headers).map(([key, value]) => [
              key,
              expandEnvironmentValue(value),
            ]),
          ),
        }
      : {}),
  };
}
