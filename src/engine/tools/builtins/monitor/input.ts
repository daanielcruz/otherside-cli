import tool from "@/harness/tools/Monitor/tool.json" with { type: "json" };
import { isRecord } from "@/kernel/std/value-guards.ts";

const TIMEOUT_BOUNDS = tool.inputSchema.properties.timeout_ms;
const MIN_TIMEOUT_MS = TIMEOUT_BOUNDS.minimum;
const MAX_TIMEOUT_MS = TIMEOUT_BOUNDS.maximum;
const RFC6455_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const TAB = 9;
const NEWLINE = 10;
const FIRST_PRINTABLE = 32;
const DELETE = 127;
const LAST_C1_CONTROL = 159;

export type MonitorSource =
  | { kind: "command"; command: string }
  | { kind: "socket"; url: string; protocols?: string[] };

export interface MonitorRequest {
  description: string;
  timeoutMs: number;
  source: MonitorSource;
}

/** One reason an input was refused, in the shape the model reads it. */
export interface InputIssue {
  code: string;
  path: (string | number)[];
  message: string;
  [detail: string]: unknown;
}

function customIssue(message: string, path: (string | number)[] = []): InputIssue {
  return { code: "custom", path, message };
}

// Tab and newline show in an approval; other control characters would hide text there.
function isVisibleInApproval(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === TAB || code === NEWLINE) continue;
    if (code < FIRST_PRINTABLE || (code >= DELETE && code <= LAST_C1_CONTROL)) return false;
  }
  return true;
}

function isSocketUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "ws:" || parsed.protocol === "wss:") &&
      parsed.username === "" &&
      parsed.password === "" &&
      !/[\t\n\r]/.test(url) &&
      /^[\x00-\x7f]*$/.test(url)
    );
  } catch {
    return false;
  }
}

function timeoutIssues(timeoutMs: number): InputIssue[] {
  if (timeoutMs < MIN_TIMEOUT_MS) {
    return [
      {
        origin: "number",
        code: "too_small",
        minimum: MIN_TIMEOUT_MS,
        inclusive: true,
        path: ["timeout_ms"],
        message: `Too small: expected number to be >=${MIN_TIMEOUT_MS}`,
      },
    ];
  }
  if (timeoutMs > MAX_TIMEOUT_MS) {
    return [
      {
        origin: "number",
        code: "too_big",
        maximum: MAX_TIMEOUT_MS,
        inclusive: true,
        path: ["timeout_ms"],
        message: `timeout_ms must be ≤ ${MAX_TIMEOUT_MS}`,
      },
    ];
  }
  return [];
}

function commandIssues(command: string): InputIssue[] {
  return isVisibleInApproval(command)
    ? []
    : [
        customIssue(
          "command contains control characters that would be hidden in the approval dialog",
          ["command"],
        ),
      ];
}

function socketIssues(url: string, protocols: string[] | undefined): InputIssue[] {
  const issues: InputIssue[] = [];
  if (!isVisibleInApproval(url)) {
    issues.push(
      customIssue("url contains control characters that would be hidden in the approval dialog", [
        "ws",
        "url",
      ]),
    );
  }
  if (!isSocketUrl(url)) {
    issues.push(
      customIssue("url must be a valid ASCII ws:// or wss:// URL with no userinfo or whitespace", [
        "ws",
        "url",
      ]),
    );
  }
  for (const [index, protocol] of (protocols ?? []).entries()) {
    if (RFC6455_TOKEN.test(protocol)) continue;
    issues.push(customIssue("protocol must be an RFC 6455 token", ["ws", "protocols", index]));
  }
  if (protocols !== undefined && new Set(protocols).size !== protocols.length) {
    issues.push(customIssue("protocols must be unique", ["ws", "protocols"]));
  }
  return issues;
}

function socketSource(ws: Record<string, unknown>): MonitorSource {
  const protocols = Array.isArray(ws.protocols)
    ? ws.protocols.filter((protocol): protocol is string => typeof protocol === "string")
    : undefined;
  return {
    kind: "socket",
    url: typeof ws.url === "string" ? ws.url : "",
    ...(protocols !== undefined ? { protocols } : {}),
  };
}

/**
 * Reads a Monitor call that passed the schema: exactly one source, a visible
 * command or a well-formed socket URL, and a `timeout_ms` inside its bounds.
 */
export function parseMonitorInput(input: unknown): MonitorRequest | { issues: InputIssue[] } {
  const record = isRecord(input) ? input : {};
  const command =
    typeof record.command === "string" && record.command !== "" ? record.command : undefined;
  const ws = isRecord(record.ws) ? record.ws : undefined;
  if ((command === undefined) === (ws === undefined)) {
    return { issues: [customIssue("exactly one of command or ws")] };
  }
  const timeoutMs = typeof record.timeout_ms === "number" ? record.timeout_ms : Number.NaN;
  const source: MonitorSource =
    command !== undefined ? { kind: "command", command } : socketSource(ws ?? {});
  const issues = [
    ...(source.kind === "command"
      ? commandIssues(source.command)
      : socketIssues(source.url, source.protocols)),
    ...timeoutIssues(timeoutMs),
  ];
  if (issues.length > 0) return { issues };
  return {
    description: typeof record.description === "string" ? record.description : "",
    timeoutMs,
    source,
  };
}
