import type { AudioMethod } from "./protocol.ts";

/** How long the audio process gets for each request before it is taken as hung and killed. */
export const REQUEST_TIMEOUT_MS: Readonly<Record<AudioMethod, number>> = {
  open: 8_000,
  microphone: 8_000,
  close: 5_000,
  // Answered by the process's reader at once, never behind a device.
  clear: 2_000,
  list: 8_000,
  startCapture: 8_000,
  stopCapture: 5_000,
};

export interface AudioProcessTiming {
  requestTimeoutMs: Readonly<Record<AudioMethod, number>>;
  /** No frame for this long and the process is taken as hung; it sends one every 250 ms. */
  silenceLimitMs: number;
  /**
   * A device thread inside one call to the audio system for this long is taken as hung, even
   * with no request waiting (a device check, a fallback): longer than any request timeout, so a
   * request that waits on it is the one that reports.
   */
  stallLimitMs: number;
  /** How often the frames' arrival and the stall are checked. */
  watchIntervalMs: number;
  /** A process with nothing open and nothing asked of it ends after this long. */
  idleExitMs: number;
}

export const AUDIO_PROCESS_TIMING: AudioProcessTiming = {
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  silenceLimitMs: 3_000,
  stallLimitMs: 12_000,
  watchIntervalMs: 500,
  idleExitMs: 60_000,
};

/** Bytes written and not yet taken by the process before it is taken as no longer reading. */
export const WRITE_BACKLOG_LIMIT_BYTES = 8 * 1024 * 1024;
/** The end of the process's error output kept to explain an exit. */
export const STDERR_TAIL_BYTES = 2_000;
