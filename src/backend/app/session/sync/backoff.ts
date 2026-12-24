export const SYNC_BACKOFF_STEPS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000] as const;
export const SYNC_BACKOFF_MAX_MS = 60_000;

export const CONFLICT_BACKOFF_STEPS_MS = [500, 1_000, 2_000, 4_000] as const;
export const CONFLICT_BACKOFF_MAX_MS = 4_000;

const JITTER_MIN_FACTOR = 0.8;
const JITTER_SPAN = 0.4;

export interface SyncClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
  random(): number;
}

export const REAL_SYNC_CLOCK: SyncClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle),
  random: () => Math.random(),
};

export function computeBackoffDelayMs(args: {
  attempt: number;
  stepsMs?: readonly number[];
  maxMs?: number;
  jitter?: boolean;
  retryAfterMs?: number;
  random?: () => number;
}): number {
  const stepsMs = args.stepsMs ?? SYNC_BACKOFF_STEPS_MS;
  const maxMs = args.maxMs ?? stepsMs[stepsMs.length - 1] ?? SYNC_BACKOFF_MAX_MS;
  const index = Math.max(0, Math.min(args.attempt, stepsMs.length - 1));
  const baseMs = stepsMs[index] ?? maxMs;
  const random = args.random ?? Math.random;
  const jittered =
    args.jitter === false
      ? baseMs
      : Math.min(
          maxMs,
          Math.max(1, Math.round(baseMs * (JITTER_MIN_FACTOR + JITTER_SPAN * random()))),
        );
  if (args.retryAfterMs !== undefined && Number.isFinite(args.retryAfterMs)) {
    return Math.max(jittered, Math.max(0, Math.round(args.retryAfterMs)));
  }
  return jittered;
}
