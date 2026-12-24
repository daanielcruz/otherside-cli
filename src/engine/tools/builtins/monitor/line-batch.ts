/** Lines that arrive within this window after the first one form one event. */
export const BATCH_WINDOW_MS = 200;
const MAX_LINE_CHARS = 500;
const MAX_EVENT_CHARS = 3_000;
// An unfinished line longer than this keeps only its end.
const MAX_PENDING_CHARS = 1024 * 1024;
const TRUNCATED_LINE_SUFFIX = "...(truncated)";
const TRUNCATED_EVENT_SUFFIX = "\n...(truncated)";

/** Runs `callback` once after `delayMs` and returns what cancels it. */
export type Schedule = (callback: () => void, delayMs: number) => () => void;

const timerSchedule: Schedule = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
};

export interface LineBatcher {
  /** Takes output as it comes; complete lines are batched into events. */
  accept(chunk: string): void;
  /** Hands over the lines waiting for their window now. */
  flush(): void;
  /** Takes every waiting line, the unfinished last one included, without handing it over. */
  drain(): string | undefined;
}

function clippedLine(line: string): string {
  return line.length > MAX_LINE_CHARS
    ? `${line.slice(0, MAX_LINE_CHARS)}${TRUNCATED_LINE_SUFFIX}`
    : line;
}

function joinedEvent(lines: readonly string[]): string {
  const joined = lines.join("\n");
  return joined.length > MAX_EVENT_CHARS
    ? `${joined.slice(0, MAX_EVENT_CHARS)}${TRUNCATED_EVENT_SUFFIX}`
    : joined;
}

/**
 * Turns a stream of output into events: each non-blank line, trimmed and
 * clipped, waits up to the batch window so lines printed together arrive as
 * one event.
 */
export function createLineBatcher(
  onEvent: (event: string) => void,
  schedule: Schedule = timerSchedule,
): LineBatcher {
  let pending = "";
  let lines: string[] = [];
  let cancelWindow: (() => void) | null = null;

  const takeEvent = (): string | undefined => {
    cancelWindow?.();
    cancelWindow = null;
    if (lines.length === 0) return undefined;
    const event = joinedEvent(lines);
    lines = [];
    return event;
  };

  const flush = (): void => {
    const event = takeEvent();
    if (event !== undefined) onEvent(event);
  };

  const drain = (): string | undefined => {
    const unfinished = pending.trim();
    pending = "";
    if (unfinished.length > 0) lines.push(clippedLine(unfinished));
    return takeEvent();
  };

  return {
    accept(chunk: string): void {
      pending = `${pending}${chunk}`.slice(-MAX_PENDING_CHARS);
      const complete = pending.split("\n");
      pending = complete.pop() ?? "";
      for (const line of complete) {
        const trimmed = line.trim();
        if (trimmed.length > 0) lines.push(clippedLine(trimmed));
      }
      if (lines.length > 0 && cancelWindow === null) {
        cancelWindow = schedule(flush, BATCH_WINDOW_MS);
      }
    },
    flush,
    drain,
  };
}
