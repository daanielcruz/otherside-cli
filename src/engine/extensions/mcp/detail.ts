import type { ExtDetail, ExtStoredPair } from "@/engine/extensions/types.ts";
import { maskMcpUrl, redactMcpText } from "@/kernel/mcp/display.ts";
import { isExpired, loadOAuthToken } from "@/kernel/mcp/oauth/token-store.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { environmentReferences, unsetServerVariables } from "@/kernel/mcp/server-config.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { commandLine, type McpRowContext, mcpRow, mcpSourceLabel } from "./rows.ts";
import type { McpServerEntry } from "./servers.ts";
import { type McpToolView, mcpToolDetail, mcpToolRow } from "./tools.ts";

const MASKED_VALUE = "••••";

/** The keys this agent acts on, per transport; any other key of a stored entry is kept as written. */
const KNOWN_KEYS: Record<"stdio" | "remote", ReadonlySet<string>> = {
  stdio: new Set(["type", "command", "args", "env", "cwd", "timeout"]),
  remote: new Set(["type", "url", "headers", "oauth", "oauthScopes", "timeout"]),
};

/** Stored pairs by name, with the environment variables each value reads; never the values. */
export function storedPairs(
  values: Record<string, string> | undefined,
): ExtStoredPair[] | undefined {
  if (values === undefined) return undefined;
  return Object.entries(values).map(([key, value]) => {
    const names = [...new Set(environmentReferences(value).map((reference) => reference.name))];
    return { key, stored: true, ...(names.length > 0 ? { references: names } : {}) };
  });
}

export function keptAsWritten(entry: McpServerEntry): string[] {
  if (!isRecord(entry.raw) || entry.config === null) return [];
  const known = KNOWN_KEYS[entry.config.type === "stdio" ? "stdio" : "remote"];
  return Object.keys(entry.raw).filter((key) => !known.has(key));
}

function signIn(entry: McpServerEntry, config: McpServerConfig) {
  if (config.type !== "http" && config.type !== "sse")
    return { state: "none", label: "No sign-in" } as const;
  if (Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization"))
    return { state: "configured", label: "Uses its own Authorization header" } as const;
  const runtime = entry.runtime && entry.runtime.type !== "stdio" ? entry.runtime.url : config.url;
  const token = loadOAuthToken(entry.name, runtime);
  return token !== null && !isExpired(token)
    ? ({ state: "signed_in", label: "Signed in" } as const)
    : ({ state: "signed_out", label: "Not signed in" } as const);
}

function maskedLines(pairs: ExtStoredPair[] | undefined) {
  return (pairs ?? []).map(({ key }) => ({ label: key, value: MASKED_VALUE }));
}

/** `tools` are the last check's on this connection, absent when it found none to list. */
export function mcpDetail(
  entry: McpServerEntry,
  context: McpRowContext,
  tools: McpToolView[] | undefined,
): ExtDetail {
  const row = mcpRow(entry, context);
  const config = entry.config;
  if (config === null) {
    return {
      row,
      detail: null,
      sections: [
        {
          title: "Connection",
          lines: [
            { label: "Source", value: mcpSourceLabel(entry) },
            ...(entry.path ? [{ label: "File", value: entry.path }] : []),
            { label: "Problem", value: entry.problem ?? "" },
          ],
        },
      ],
    };
  }
  const last = entry.runtime ? context.checks.last(entry.id, entry.runtime) : undefined;
  const environment = config.type === "stdio" ? storedPairs(config.env) : undefined;
  const headers = config.type === "stdio" ? undefined : storedPairs(config.headers);
  const sign = signIn(entry, config);
  const kept = keptAsWritten(entry);
  const missing = unsetServerVariables(config);
  const instructions =
    last?.result.kind === "connected" && last.result.instructions
      ? redactMcpText(last.result.instructions, config)
      : undefined;
  const toolsError = last?.result.kind === "connected" ? last.result.toolsError : undefined;
  const detail = {
    kind: "mcp_server",
    name: entry.name,
    transport: config.type,
    ...(config.type === "stdio"
      ? { command: { text: commandLine(config), ...(config.cwd ? { cwd: config.cwd } : {}) } }
      : { address: maskMcpUrl(config.url) }),
    ...(environment ? { environment } : {}),
    ...(headers ? { headers } : {}),
    signIn: sign,
    ...(config.timeout !== undefined ? { timeoutMs: config.timeout } : {}),
    keptAsWritten: kept,
    missingVariables: missing,
    ...(last ? { checkedAt: last.at.toISOString() } : {}),
    ...(instructions ? { instructions } : {}),
    ...(tools ? { tools: tools.map(mcpToolDetail) } : {}),
    ...(toolsError ? { toolsError } : {}),
  };
  const lines = [
    { label: "Type", value: config.type },
    config.type === "stdio"
      ? { label: "Command", value: commandLine(config) }
      : { label: "Address", value: maskMcpUrl(config.url) },
    ...(config.type === "stdio" && config.cwd
      ? [{ label: "Working directory", value: config.cwd }]
      : []),
    ...(config.timeout !== undefined
      ? [{ label: "Time limit", value: `${config.timeout} ms` }]
      : []),
    { label: "Sign-in", value: sign.label },
    { label: "Source", value: mcpSourceLabel(entry) },
    ...(entry.path ? [{ label: "File", value: entry.path }] : []),
    ...(kept.length > 0 ? [{ label: "Kept as written", value: kept.join(", ") }] : []),
    ...(missing.length > 0 ? [{ label: "Variables not set", value: missing.join(", ") }] : []),
    ...(last ? [{ label: "Checked", value: last.at.toISOString() }] : []),
  ];
  return {
    row,
    detail,
    sections: [
      { title: "Connection", lines },
      ...(environment?.length ? [{ title: "Environment", lines: maskedLines(environment) }] : []),
      ...(headers?.length ? [{ title: "Headers", lines: maskedLines(headers) }] : []),
      ...(instructions ? [{ title: "Instructions", text: instructions }] : []),
      ...(tools
        ? [{ title: "Tools", rows: tools.map((view) => mcpToolRow(view, row.source)) }]
        : []),
    ],
  };
}
