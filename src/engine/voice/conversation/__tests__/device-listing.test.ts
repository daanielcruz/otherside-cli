import { describe, expect, it } from "bun:test";
import {
  createDeviceListing,
  RECENT_LISTING_MS,
} from "@/engine/voice/conversation/device-listing.ts";
import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";
import { PLACEHOLDER_DEVICES } from "./audio-component-fixture.ts";

function pendingLister() {
  const resolvers: Array<(devices: AudioDeviceList | null) => void> = [];
  return {
    resolvers,
    lister: () =>
      new Promise<AudioDeviceList | null>((resolve) => {
        resolvers.push(resolve);
      }),
  };
}

describe("device listing", () => {
  it("shares one listing between requests made while it is in flight", async () => {
    const { resolvers, lister } = pendingLister();
    const listing = createDeviceListing(lister, () => 0);

    const first = listing.list();
    const second = listing.list();
    expect(resolvers).toHaveLength(1);

    resolvers[0]?.(PLACEHOLDER_DEVICES);
    expect(await first).toBe(PLACEHOLDER_DEVICES);
    expect(await second).toBe(PLACEHOLDER_DEVICES);
  });

  it("starts a new listing for a request made after the last one settled", async () => {
    const { resolvers, lister } = pendingLister();
    const listing = createDeviceListing(lister, () => 0);

    const first = listing.list();
    resolvers[0]?.(PLACEHOLDER_DEVICES);
    await first;
    const second = listing.list();
    expect(resolvers).toHaveLength(2);

    resolvers[1]?.({ inputs: [], outputs: [] });
    expect(await second).toEqual({ inputs: [], outputs: [] });
  });

  it("keeps the last devices only for the recent listing lifetime", async () => {
    let clock = 1_000;
    const listing = createDeviceListing(
      async () => PLACEHOLDER_DEVICES,
      () => clock,
    );
    expect(listing.recent()).toBeNull();

    await listing.list();
    clock += RECENT_LISTING_MS - 1;
    expect(listing.recent()).toBe(PLACEHOLDER_DEVICES);
    clock += 1;
    expect(listing.recent()).toBeNull();
  });

  it("reports a failed listing as no devices and lists again on the next request", async () => {
    let attempts = 0;
    const listing = createDeviceListing(
      async () => {
        attempts++;
        if (attempts === 1) throw new Error("audio system unavailable");
        return PLACEHOLDER_DEVICES;
      },
      () => 0,
    );

    expect(await listing.list()).toBeNull();
    expect(listing.recent()).toBeNull();
    expect(await listing.list()).toBe(PLACEHOLDER_DEVICES);
  });

  it("does not remember a listing that found no audio component", async () => {
    const listing = createDeviceListing(
      async () => null,
      () => 0,
    );
    expect(await listing.list()).toBeNull();
    expect(listing.recent()).toBeNull();
  });
});
