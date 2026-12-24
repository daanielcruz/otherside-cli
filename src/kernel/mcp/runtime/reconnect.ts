import type { McpServerConfig, McpTransport } from "@/kernel/mcp/protocol/types.ts";

/** Attempts to bring back a remote connection that ended on its own. */
export const RECONNECT_ATTEMPTS = 5;

/** Further attempts after a remote server's first connection failed for a passing reason. */
export const FIRST_DIAL_RETRIES = 3;

const BACKOFF_START_MS = 1_000;
const BACKOFF_CEILING_MS = 30_000;

/** The wait after the `failures`-th failure in a row: one second, doubling, capped at thirty. */
export function reconnectDelayMs(failures: number): number {
  return Math.min(BACKOFF_START_MS * 2 ** (failures - 1), BACKOFF_CEILING_MS);
}

function backoffAfterFailures(count: number): number[] {
  return Array.from({ length: count }, (_, index) => reconnectDelayMs(index + 1));
}

/** Attempts to reopen a remote server's listening stream that dropped, before the connection is taken as lost. */
export const LISTEN_REOPEN_ATTEMPTS = 2;

const LISTEN_REOPEN_START_MS = 1_000;
const LISTEN_REOPEN_GROWTH = 1.5;

/** The wait before the `attempt`-th reopen of a listening stream: one second, growing by half each time, capped at thirty. */
export function listenReopenDelayMs(attempt: number): number {
  return Math.min(
    LISTEN_REOPEN_START_MS * LISTEN_REOPEN_GROWTH ** (attempt - 1),
    BACKOFF_CEILING_MS,
  );
}

/** The wait before each attempt to reconnect: the first goes at once. */
export const RECONNECT_DELAYS_MS: readonly number[] = [
  0,
  ...backoffAfterFailures(RECONNECT_ATTEMPTS - 1),
];

/** The wait before each retry of a first connection; the failed first attempt came before them. */
export const FIRST_DIAL_RETRY_DELAYS_MS: readonly number[] =
  backoffAfterFailures(FIRST_DIAL_RETRIES);

/**
 * A dropped connection is dialed again only over the network. A local process
 * that exited does not come back by itself, and spawning a command that just
 * crashed would only repeat the crash, so its tools leave at once.
 */
const RECONNECTING_TRANSPORTS: ReadonlySet<McpTransport> = new Set(["http", "sse", "ws"]);

/** Transports whose failed first connection is retried when the failure is a passing one. */
const FIRST_DIAL_RETRY_TRANSPORTS: ReadonlySet<McpTransport> = new Set(["http", "sse"]);

export function reconnectsAfterDrop(config: McpServerConfig): boolean {
  return RECONNECTING_TRANSPORTS.has(config.type);
}

export function retriesFirstDial(config: McpServerConfig): boolean {
  return FIRST_DIAL_RETRY_TRANSPORTS.has(config.type);
}

/** How the waits between attempts pass. Tests drive their own. */
export interface ReconnectClock {
  /** Settles after `ms`, or as soon as `signal` aborts. Never rejects. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

const realClock: ReconnectClock = {
  wait: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      // A wait between attempts is never a reason to keep the process alive.
      timer.unref?.();
      signal.addEventListener("abort", done, { once: true });
    }),
};

let clock: ReconnectClock = realClock;

export function reconnectClock(): ReconnectClock {
  return clock;
}

export function setReconnectClockForTests(testClock: ReconnectClock | null): void {
  clock = testClock ?? realClock;
}
