/** Top-level record kinds of the agent store's session lines, as its files are known to hold them. */
export const KNOWN_RECORD_KINDS = [
  "user",
  "assistant",
  "attachment",
  "system",
  "summary",
  "ai-title",
  "custom-title",
  "last-prompt",
  "permission-mode",
  "mode",
  "cost-state",
  "file-history-snapshot",
  "file-history-delta",
  "queue-operation",
  "api-request",
  "api-request-blob",
  "api-request-shape",
  "session-owner",
  "frame-link",
  "artifact-autoreact-ledger",
  "artifact-comment-monitor",
  "atis-latch",
  "tools-used",
  "tag",
  "agent-name",
  "agent-color",
  "agent-setting",
  "pr-link",
  "task-summary",
  "attribution-snapshot",
  "worktree-state",
  "content-replacement",
  "continued-in",
  "memory-mode",
  "progress",
  "bridge-session",
  "relocated",
] as const;

const KNOWN_RECORD_KIND_SET: ReadonlySet<string> = new Set(KNOWN_RECORD_KINDS);

export const KNOWN_SYSTEM_SUBTYPES = [
  "compact_boundary",
  "turn_duration",
  "local_command",
  "informational",
  "away_summary",
  "scheduled_task_fire",
] as const;

const KNOWN_SYSTEM_SUBTYPE_SET: ReadonlySet<string> = new Set(KNOWN_SYSTEM_SUBTYPES);

/** Kinds that hold the requests another client sent: kept in the file, never read or shared. */
export const REQUEST_RECORD_KINDS: ReadonlySet<string> = new Set([
  "api-request",
  "api-request-blob",
  "api-request-shape",
]);

/** The newest client version whose files this module has been checked against. */
export const NEWEST_KNOWN_CLIENT_VERSION = "2.1.336";

/** The name a line is counted under: its kind, and a system line's subtype. */
export function recordKindName(record: Record<string, unknown>): string | null {
  if (typeof record.type !== "string") return null;
  if (record.type === "system" && typeof record.subtype === "string") {
    return `system/${record.subtype}`;
  }
  return record.type;
}

export function isKnownRecordKind(name: string): boolean {
  if (name.startsWith("system/")) return KNOWN_SYSTEM_SUBTYPE_SET.has(name.slice("system/".length));
  return KNOWN_RECORD_KIND_SET.has(name);
}
