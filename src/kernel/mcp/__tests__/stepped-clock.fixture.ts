import type { ReconnectClock } from "@/kernel/mcp/runtime/reconnect.ts";

const DEADLINE_MS = 4_000;

/** Polls `condition` until it holds, or fails the test once the deadline passes. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** A clock whose waits pass only when the test lets them, and that remembers each one asked for. */
export interface SteppedClock {
  clock: ReconnectClock;
  /** Every wait asked for, in order, in milliseconds. */
  requested: number[];
  /** Waits until a wait is pending, lets it pass, and says how long it was. */
  passNext(): Promise<number>;
  /** Passes waits until `count` of them have passed in all. */
  passUntil(count: number): Promise<void>;
  pending(): number;
}

export function steppedClock(): SteppedClock {
  const requested: number[] = [];
  const pending: { ms: number; release: () => void }[] = [];
  let passed = 0;
  const clock: ReconnectClock = {
    wait: (ms, signal) =>
      new Promise<void>((resolve) => {
        requested.push(ms);
        const entry = {
          ms,
          release: () => {
            const index = pending.indexOf(entry);
            if (index >= 0) pending.splice(index, 1);
            resolve();
          },
        };
        pending.push(entry);
        signal.addEventListener("abort", entry.release, { once: true });
      }),
  };
  async function passNext(): Promise<number> {
    await until(() => pending.length > 0, "a wait between attempts");
    const next = pending[0]!;
    next.release();
    passed += 1;
    return next.ms;
  }
  return {
    clock,
    requested,
    passNext,
    async passUntil(count) {
      while (passed < count) await passNext();
    },
    pending: () => pending.length,
  };
}
