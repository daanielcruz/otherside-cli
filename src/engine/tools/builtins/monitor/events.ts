import { createLineBatcher, type Schedule } from "./line-batch.ts";
import { createTokenBucket } from "./rate-limit.ts";

// Ten events at once, then one more every two seconds.
const BURST_EVENTS = 10;
const EVENT_REFILL_MS = 2_000;
// Suppression that has lasted this long stops the monitor.
const SUSTAINED_FLOOD_MS = 30_000;
// A pause this long after the last suppressed event ends the flood.
const FLOOD_QUIET_MS = EVENT_REFILL_MS * 3;
const MS_PER_SECOND = 1_000;

function suppressedNotice(count: number): string {
  return `[${count} events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]`;
}

function floodStopNotice(count: number, floodMs: number): string {
  return `[Monitor stopped — too much output (${count} events suppressed over ${Math.round(floodMs / MS_PER_SECOND)}s). Restart with a more selective source.]`;
}

export interface MonitorEventStreamOptions {
  /** Hands one event, or a notice about the watch itself, to whoever started the monitor. */
  deliver: (event: string) => void;
  /** Stops the watched source; false when it had already ended. */
  stopSource: () => boolean;
  now?: () => number;
  schedule?: Schedule;
}

export interface MonitorEventStream {
  /** Takes the source's output as it comes. */
  accept(chunk: string): void;
  /** Delivers the lines still inside their batch window now. */
  flush(): void;
  /** True once the stream delivers nothing more: its source ended or flooded. */
  isClosed(): boolean;
  /** Events delivered so far, notices about the watch not counted. */
  deliveredCount(): number;
  /** Delivers nothing more, whatever the source still prints. */
  close(): void;
  /**
   * Ends the stream when its source ends: the last lines come back as one
   * final event when the rate allows it, for the closing notification to carry.
   */
  finish(): string | undefined;
}

/**
 * The events of one monitor. Lines printed together arrive as one event; a
 * source that prints faster than the rate allows has its surplus counted and
 * reported, and one that keeps flooding is stopped.
 */
export function createMonitorEventStream(options: MonitorEventStreamOptions): MonitorEventStream {
  const now = options.now ?? Date.now;
  const bucket = createTokenBucket(BURST_EVENTS, EVENT_REFILL_MS, now);
  let delivered = 0;
  let suppressed = 0;
  let floodStartedAt: number | undefined;
  let lastSuppressedAt: number | undefined;
  let closed = false;

  const admit = (): boolean => {
    if (!bucket.tryTake()) {
      suppressed += 1;
      lastSuppressedAt = now();
      floodStartedAt ??= lastSuppressedAt;
      return false;
    }
    if (suppressed > 0) {
      options.deliver(suppressedNotice(suppressed));
      suppressed = 0;
      if (lastSuppressedAt !== undefined && now() - lastSuppressedAt > FLOOD_QUIET_MS) {
        floodStartedAt = undefined;
      }
    }
    delivered += 1;
    return true;
  };

  const stopFlood = (): void => {
    if (floodStartedAt === undefined || now() - floodStartedAt <= SUSTAINED_FLOOD_MS) return;
    closed = true;
    if (options.stopSource()) {
      options.deliver(floodStopNotice(suppressed, now() - floodStartedAt));
    }
  };

  const batcher = createLineBatcher((event) => {
    if (closed) return;
    if (admit()) {
      options.deliver(event);
      return;
    }
    stopFlood();
  }, options.schedule);

  return {
    accept: batcher.accept,
    flush: batcher.flush,
    isClosed: () => closed,
    deliveredCount: () => delivered,
    close: () => {
      closed = true;
    },
    finish(): string | undefined {
      const last = closed ? undefined : batcher.drain();
      closed = true;
      return last !== undefined && admit() ? last : undefined;
    },
  };
}
