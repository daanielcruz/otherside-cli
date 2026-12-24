import type { AudioDevice, AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import { parseAudioDevice } from "./events.ts";
import type { AudioProcess } from "./supervisor.ts";

function devicesOf(value: unknown): AudioDevice[] {
  if (!Array.isArray(value)) throw new Error("the audio process listed something unreadable");
  return value.map((entry) => {
    const device = parseAudioDevice(entry);
    if (!device) throw new Error("the audio process listed something unreadable");
    return device;
  });
}

/** Every microphone and speaker the system offers, listed in the audio process. Opens no stream. */
export async function listAudioDevices(audio: AudioProcess): Promise<AudioDeviceList> {
  const listed = await audio.request("list", {});
  if (typeof listed !== "object" || listed === null) {
    throw new Error("the audio process listed something unreadable");
  }
  const { inputs, outputs } = listed as Record<string, unknown>;
  return { inputs: devicesOf(inputs), outputs: devicesOf(outputs) };
}
