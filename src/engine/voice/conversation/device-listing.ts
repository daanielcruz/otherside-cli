import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import { loadAudioComponent } from "./component.ts";

/**
 * Long enough to cover leaving a settings page and coming back in one visit,
 * short enough that a device plugged in meanwhile is not hidden for long. A
 * recent list is only what a page shows until the fresh listing returns.
 */
export const RECENT_LISTING_MS = 30_000;

type DeviceLister = () => Promise<AudioDeviceList | null>;

export interface DeviceListing {
  /** The listing in flight, started when none is; null when the devices cannot be listed. */
  list(): Promise<AudioDeviceList | null>;
  /** The last devices found, while they are recent. */
  recent(): AudioDeviceList | null;
}

export function createDeviceListing(lister: DeviceLister, now: () => number): DeviceListing {
  let inFlight: Promise<AudioDeviceList | null> | null = null;
  let last: { devices: AudioDeviceList; at: number } | null = null;

  return {
    list() {
      inFlight ??= lister()
        .then(
          (devices) => {
            if (devices !== null) last = { devices, at: now() };
            return devices;
          },
          () => null,
        )
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
    recent() {
      return last !== null && now() - last.at < RECENT_LISTING_MS ? last.devices : null;
    },
  };
}

async function listConversationDevicesNow(): Promise<AudioDeviceList | null> {
  const component = loadAudioComponent();
  return component === null ? null : component.listDevices();
}

const conversationDevices = createDeviceListing(listConversationDevicesNow, Date.now);

/**
 * The devices a conversation can open, or null without the audio component. Listed in the audio
 * process, so a listing the system holds up never holds up the cli; opens no stream.
 */
export function listConversationDevices(): Promise<AudioDeviceList | null> {
  return conversationDevices.list();
}

export function recentConversationDevices(): AudioDeviceList | null {
  return conversationDevices.recent();
}
