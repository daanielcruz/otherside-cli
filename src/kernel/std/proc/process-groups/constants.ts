export const GROUP_GRACE_MS = 1_500;
/** A server holds no work of the user's, so one that ignores the request to stop is not waited on for long. */
export const SERVICE_GRACE_MS = 500;
export const GROUP_POLL_MS = 100;
export const PROCESS_TABLE_TIMEOUT_MS = 500;
export const SPAWN_HANDSHAKE_MS = 500;
export const MAX_JOURNAL_BYTES = 1_048_576;
/** Inherited by every descendant of an owned spawn; names the group that started it. */
export const GROUP_MARKER_ENV = "OTHERSIDE_PROCESS_GROUPS";
