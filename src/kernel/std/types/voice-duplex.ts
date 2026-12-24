/**
 * How a spoken conversation shares the line. `full`: the microphone stays open while the
 * model speaks, with the system's echo canceller; without one it falls back to `half`.
 * `half`: the microphone is closed while playback is audible and for a short tail after.
 * `headphones`: always open, no canceller asked for.
 */
export const DUPLEX_MODES = ["full", "half", "headphones"] as const;
export type DuplexMode = (typeof DUPLEX_MODES)[number];

export const DEFAULT_DUPLEX_MODE: DuplexMode = "full";

export function isDuplexMode(value: unknown): value is DuplexMode {
  return DUPLEX_MODES.some((mode) => mode === value);
}
