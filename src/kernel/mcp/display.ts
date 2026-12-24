import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import type { McpScope } from "./config.ts";
import { expandServerEnvironment } from "./server-config.ts";

const MASK = "[REDACTED]";
/** One- and two-character values are only masked in credential contexts. */
const MIN_LITERAL_SECRET_LENGTH = 3;
/** C0 and C1 controls, plus the bidirectional overrides that can make shown text read differently. */
const TERMINAL_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const SENSITIVE_ARGUMENT =
  /(?:api[_-]?key|secret|token|password|passwd|credential|authorization|cookie|private[_-]?key)/i;

export function mcpScopeLabel(scope: McpScope): string {
  switch (scope) {
    case "local":
      return "Local config (private to you in this project)";
    case "project":
      return "Project config (shared via .mcp.json)";
    case "user":
      return "User config (available in all your projects)";
    case "dynamic":
      return "Dynamic config (from command line or plugins)";
  }
}

/** What resetting a project's server choices leaves in effect, one line each, as the terminal says it. */
export function projectChoicesResetReport(
  rows: ReadonlyArray<{
    name: string;
    projectStatus?: "approved" | "rejected" | "pending";
    enabled: boolean;
    permitted: boolean;
  }>,
): string[] {
  const lines = [
    "Project-scoped (.mcp.json) server approvals and rejections stored for this project have been reset.",
  ];
  const approved = rows
    .filter((row) => row.projectStatus === "approved" && row.enabled && row.permitted)
    .map((row) => row.name);
  const rejected = rows.filter((row) => row.projectStatus === "rejected").map((row) => row.name);
  if (approved.length)
    lines.push(
      `${approved.length} server${approved.length === 1 ? "" : "s"} (${approved.join(", ")}) ${approved.length === 1 ? "is" : "are"} still approved by other settings and will connect automatically without prompting.`,
    );
  if (rejected.length)
    lines.push(
      `${rejected.length} server${rejected.length === 1 ? "" : "s"} (${rejected.join(", ")}) remain${rejected.length === 1 ? "s" : ""} rejected by other settings and will not prompt.`,
    );
  if (rows.some((row) => row.projectStatus === "pending"))
    lines.push("You will be prompted for approval next time you start otherside.");
  return lines;
}

export function maskMcpUrl(value: string): string {
  return redactUrl(value, new Set());
}

function redactUrl(value: string, pathValues: ReadonlySet<string>): string {
  try {
    const url = new URL(value);
    if (!url.host) return "[redacted URL]";
    const port = url.port ? `:${url.port}` : "";
    const path = redactPath(url.pathname, pathValues).replace(/\/$/, "");
    return `${url.protocol}//${redactHostname(url.hostname)}${port}${path}`;
  } catch {
    return "[redacted URL]";
  }
}

export function maskMcpConfig(config: McpServerConfig): McpServerConfig {
  if (config.type !== "stdio") {
    return {
      ...config,
      url: maskMcpUrl(config.url),
      ...(config.headers
        ? { headers: Object.fromEntries(Object.keys(config.headers).map((name) => [name, MASK])) }
        : {}),
    };
  }
  let hideNext = false;
  const args = config.args.map((argument) => {
    const hide = hideNext;
    hideNext =
      argument.startsWith("-") && SENSITIVE_ARGUMENT.test(argument) && !argument.includes("=");
    return hide ? MASK : redactCommandWord(argument, config);
  });
  return {
    ...config,
    command: redactCommandWord(config.command, config),
    args,
    ...(config.env
      ? { env: Object.fromEntries(Object.keys(config.env).map((name) => [name, MASK])) }
      : {}),
  };
}

/** Path segments a server address commonly carries that say nothing secret. */
const GENERIC_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "api",
  "events",
  "http",
  "mcp",
  "message",
  "messages",
  "rpc",
  "sse",
  "stream",
  "v1",
  "v2",
  "v3",
  "ws",
]);

/** Only DNS labels with a key prefix or token-like entropy are private. */
function credentialLabel(label: string): boolean {
  if (
    /^(?:sk[-_]|pk[-_](?:live|test)[-_]|gh[pousr]_|github_pat_|xox[baprs][-_]|AKIA)/i.test(label)
  ) {
    return true;
  }
  if (label.length < 24 || !/[a-z]/i.test(label)) return false;
  const counts = new Map<string, number>();
  for (const character of label.toLowerCase()) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / label.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy >= 4.2 || (entropy >= 3.5 && /\d/.test(label));
}

function redactHostname(hostname: string): string {
  return hostname
    .split(".")
    .map((label) => (credentialLabel(label) ? MASK : label))
    .join(".");
}

/** Address values are only replaced inside an address, never as words in prose. */
function configuredPathValues(configs: readonly McpServerConfig[]): ReadonlySet<string> {
  const values = new Set<string>();
  for (const config of configs) {
    if (config.type === "stdio") continue;
    try {
      for (const segment of new URL(config.url).pathname.split("/")) {
        const value = decodedPart(segment);
        if (value && !GENERIC_PATH_SEGMENTS.has(value.toLowerCase())) values.add(value);
      }
    } catch {
      // An invalid configured URL supplies no path values.
    }
  }
  return values;
}

function redactPath(path: string, values: ReadonlySet<string>): string {
  return path
    .split("/")
    .map((segment) => {
      const value = decodedPart(segment);
      return values.has(value) || credentialLabel(value) ? MASK : segment;
    })
    .join("/");
}

function decodedPart(part: string): string {
  let decoded = part;
  try {
    while (true) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) return decoded;
      decoded = next;
    }
  } catch {
    return decoded;
  }
}

function configuredSecrets(server: McpServerConfig): string[] {
  if (server.type !== "stdio") {
    const values = Object.values(server.headers ?? {});
    try {
      const url = new URL(server.url);
      values.push(url.password);
      // Alphabetic username and fragment labels stay readable outside addresses.
      values.push(
        ...[url.username, url.hash.slice(1)].filter((part) => !/^[a-z]+$/i.test(decodedPart(part))),
      );
      values.push(...url.pathname.split("/").filter((part) => decodedPart(part).includes("/")));
    } catch {
      // Invalid addresses have no separable credential fields.
    }
    return values
      .flatMap((value) => [value, decodedPart(value)])
      .filter((value) => value.length >= MIN_LITERAL_SECRET_LENGTH);
  }
  const values = Object.values(server.env ?? {});
  for (let index = 0; index < server.args.length; index++) {
    const argument = server.args[index]!;
    if (!argument.startsWith("-") || !SENSITIVE_ARGUMENT.test(argument)) continue;
    const separator = argument.indexOf("=");
    const value = separator >= 0 ? argument.slice(separator + 1) : server.args[++index];
    if (value) values.push(value);
  }
  return values;
}

function redactHeaders(text: string, configs: readonly McpServerConfig[]): string {
  const names = new Set(
    configs.flatMap((config) =>
      config.type === "stdio"
        ? []
        : Object.keys(config.headers ?? {}).map((name) => name.toLowerCase()),
    ),
  );
  return text.replace(
    /\b([\w-]+)(["']?\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/g,
    (match: string, name: string, separator: string) =>
      names.has(name.toLowerCase()) ? `${name}${separator}${MASK}` : match,
  );
}

/** Scrub both literal and expanded credentials before any diagnostic reaches the terminal. */
/** A word of a server's command that names a file on this machine rather than an address. */
const LOCAL_PATH = /^(?:\/(?!\/)|\.{1,2}[\\/]|~[\\/]|[A-Za-z]:[\\/])/;

/**
 * One word of a server's command as it is shown. A local path reads as written,
 * hiding only what the configuration itself holds as a secret; anything else is
 * masked as any server text is.
 */
function redactCommandWord(word: string, config: McpServerConfig): string {
  if (!LOCAL_PATH.test(word)) return redactMcpText(word, config);
  return maskConfiguredSecrets(word, serverConfigs(config)).replace(TERMINAL_UNSAFE, " ");
}

function serverConfigs(config?: McpServerConfig): McpServerConfig[] {
  return config ? [config, expandServerEnvironment(config)] : [];
}

/** Every secret value the configuration holds, longest first so none hides inside another. */
function maskConfiguredSecrets(text: string, configs: readonly McpServerConfig[]): string {
  let result = text;
  const values = configs.flatMap(configuredSecrets);
  for (const value of [...new Set(values)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    result = result.replaceAll(value, MASK);
  }
  return result;
}

export function redactMcpText(text: string, config?: McpServerConfig): string {
  const configs = serverConfigs(config);
  const pathValues = configuredPathValues(configs);
  return redactHeaders(maskConfiguredSecrets(text, configs), configs)
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (url) => redactUrl(url, pathValues))
    .replace(/(?<![\w/])\/(?!\/)[^\s"'<>?,;#)]+/g, (path) => redactPath(path, pathValues))
    .replace(/[^\s"'<>/@]+@(?=[a-z0-9][a-z0-9.-]*)/gi, `${MASK}@`)
    .replace(/\b(?:[a-z0-9_][a-z0-9_-]*\.)+[a-z][a-z0-9-]*\b/gi, redactHostname)
    .replace(/#[^\s"'<>]+/g, `#${MASK}`)
    .replace(/\?[\w.%~+-]+=[^\s"'<>#),;]*/g, (query) =>
      query.replace(/([?&][\w.%~+-]+=)[^&#]*/g, `$1${MASK}`),
    )
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, MASK)
    .replace(
      /((?:api[_-]?key|secret|token|password|passwd|credential|authorization|cookie)[\w.-]*["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      `$1${MASK}`,
    )
    .replace(TERMINAL_UNSAFE, " ");
}
