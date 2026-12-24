import { describe, expect, it } from "bun:test";
import { OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import { createVoicePeer } from "@/engine/voice/conversation/peer.ts";
import { watchNetwork } from "./network-watch.ts";
import { runPeerLoopback, toneErrorDecibels } from "./peer-loopback.ts";

describe("conversation peer connection", () => {
  it("carries a tone both ways and a data channel message between two peers over loopback", async () => {
    const result = await runPeerLoopback();
    expect(result.texts).toEqual(["ready"]);
    expect(result.answererReceived).toBe(50);
    expect(result.returned.length).toBe(50 * OPUS_FRAME_SAMPLES);
    expect(result.lost).toBe(0);
    expect(toneErrorDecibels(result.returned)).toBeLessThan(-60);
    expect([...new Set(result.network.sentTo)]).toEqual(["127.0.0.1"]);
    expect(result.network.refused).toEqual([]);
    expect(result.network.opened).toEqual([]);
  }, 30_000);

  it("offers one Opus track and the data channel without asking any STUN host", async () => {
    const { value: sdp, activity } = await watchNetwork(async () => {
      const peer = createVoicePeer({ dataChannelLabel: "events" });
      try {
        return await peer.createOffer();
      } finally {
        await peer.close();
      }
    });
    expect(activity.refused).toEqual([]);
    expect(activity.sentTo).toEqual([]);
    expect(sdp).not.toContain("typ srflx");
    expect(sdp).toMatch(/a=rtpmap:\d+ opus\/48000\/2/i);
    expect(sdp).toContain("minptime=10;useinbandfec=1");
    expect(sdp).toContain("m=application");
    expect(sdp.match(/^m=audio/gm)).toHaveLength(1);
  }, 30_000);

  it("rejects a connection that never completes within the wait", async () => {
    const peer = createVoicePeer({ dataChannelLabel: "events", hostAddress: "127.0.0.1" });
    try {
      await watchNetwork(() => peer.createOffer());
      await expect(peer.connected(50)).rejects.toThrow("did not connect in time");
    } finally {
      await peer.close();
    }
  });
});
