/** The two sides of the system's audio: a microphone is an input, a speaker an output. */
export const AUDIO_DIRECTIONS = ["input", "output"] as const;
export type AudioDirection = (typeof AUDIO_DIRECTIONS)[number];

export interface AudioDevice {
  /** Stable across runs while the device stays connected; what a selection names. */
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AudioDeviceList {
  inputs: AudioDevice[];
  outputs: AudioDevice[];
}

export function devicesForDirection(
  list: AudioDeviceList | null | undefined,
  direction: AudioDirection,
): readonly AudioDevice[] | null {
  if (!list) return null;
  return direction === "input" ? list.inputs : list.outputs;
}

/**
 * The device id to use for a saved choice; undefined means the system default.
 * Only a successful listing can decide a saved device is absent; while the
 * listing is pending or failed (null/undefined), the saved id is kept.
 */
export function effectiveAudioDevice(
  saved: string | undefined,
  connected: readonly AudioDevice[] | null | undefined,
): string | undefined {
  if (!saved) return undefined;
  if (!connected) return saved;
  return connected.some((device) => device.id === saved) ? saved : undefined;
}
