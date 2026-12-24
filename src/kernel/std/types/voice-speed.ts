/**
 * Speaking speed presets for spoken conversations on every provider, as playback rate
 * multipliers. None goes past 1.5: the Claude voice service closes a call asked for more.
 */
export const VOICE_SPEEDS = [0.75, 1, 1.25, 1.5] as const;
export type VoiceSpeed = (typeof VOICE_SPEEDS)[number];

export const DEFAULT_VOICE_SPEED: VoiceSpeed = 1;

const VOICE_SPEED_SET: ReadonlySet<number> = new Set(VOICE_SPEEDS);

export function isVoiceSpeed(value: unknown): value is VoiceSpeed {
  return typeof value === "number" && VOICE_SPEED_SET.has(value);
}

export function resolveVoiceSpeed(value: unknown): VoiceSpeed {
  return isVoiceSpeed(value) ? value : DEFAULT_VOICE_SPEED;
}

/** The preset closest to a stored speed, so a speed stored outside the presets still opens a call. */
export function presetVoiceSpeed(value: number): number {
  return nearestVoiceSpeed(value, VOICE_SPEEDS);
}

/** The speed among `allowed` closest to `value`; the slower one when two are equally close. */
export function nearestVoiceSpeed(value: number, allowed: readonly number[]): number {
  return allowed.reduce(
    (nearest, speed) => (Math.abs(speed - value) < Math.abs(nearest - value) ? speed : nearest),
    allowed[0] ?? DEFAULT_VOICE_SPEED,
  );
}
