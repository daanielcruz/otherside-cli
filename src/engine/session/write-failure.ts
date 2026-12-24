import { errnoCode, errorMessage } from "@/kernel/std/errno.ts";

/**
 * The session file could not be written. The write's own error stays the cause and
 * names what went wrong; a rollback that also failed after it rides along as context,
 * never in its place.
 */
export class SessionWriteError extends Error {
  readonly path: string;
  readonly code: string | null;
  readonly rollbackError: unknown;

  constructor(opts: { path: string; cause: unknown; rollbackError?: unknown }) {
    super(errorMessage(opts.cause), { cause: opts.cause });
    this.name = "SessionWriteError";
    this.path = opts.path;
    this.code = errnoCode(opts.cause);
    this.rollbackError = opts.rollbackError;
  }
}

export interface TranscriptWriterDegradedState {
  code: string;
  filePath: string;
}

const IMMEDIATE_CODES = new Set(["ENOSPC", "EROFS", "EDQUOT", "ENAMETOOLONG"]);
const PERMISSION_CODES = new Set(["EACCES", "EPERM"]);
const FAILURE_WINDOW_MS = 60_000;
const FAILURE_BUCKET_TTL_MS = 300_000;
const FAILURE_THRESHOLD = 3;

export class TranscriptWriterHealth {
  private readonly failures = new Map<string, { count: number; first: number; last: number }>();
  private degraded: TranscriptWriterDegradedState | null = null;
  private readonly listeners = new Set<() => void>();

  getState = (): TranscriptWriterDegradedState | null => this.degraded;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  recordFailure(filePath: string, error: unknown, now = Date.now()): void {
    const previous = this.failures.get(filePath);
    const bucket =
      previous && now - previous.last < FAILURE_BUCKET_TTL_MS
        ? { count: previous.count + 1, first: previous.first, last: now }
        : { count: 1, first: now, last: now };
    this.failures.set(filePath, bucket);
    const code = errnoCode(error) ?? "unknown";
    const immediate =
      IMMEDIATE_CODES.has(code) || (process.platform !== "win32" && PERMISSION_CODES.has(code));
    const sustained = bucket.count >= FAILURE_THRESHOLD && now - bucket.first >= FAILURE_WINDOW_MS;
    if (this.degraded !== null || (!immediate && !sustained)) return;
    this.degraded = { code, filePath };
    this.publish();
  }

  markRecovered(filePath: string): void {
    this.failures.delete(filePath);
    if (this.degraded?.filePath !== filePath) return;
    this.degraded = null;
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) listener();
  }
}

const CAUSE_DEPTH_LIMIT = 8;

/** The session write failure behind an error, however many wrappers sit around it. */
export function sessionWriteFailureOf(error: unknown): SessionWriteError | null {
  let current = error;
  for (let depth = 0; depth < CAUSE_DEPTH_LIMIT; depth++) {
    if (current instanceof SessionWriteError) return current;
    if (!(current instanceof Error)) return null;
    current = current.cause;
  }
  return null;
}
