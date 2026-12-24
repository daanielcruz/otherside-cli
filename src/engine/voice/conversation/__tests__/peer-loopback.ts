import { RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from "werift";
import { OPUS_FRAME_SAMPLES, OPUS_SAMPLE_RATE } from "@/engine/voice/conversation/format.ts";
import { JitterBuffer } from "@/engine/voice/conversation/jitter.ts";
import { createVoicePeer } from "@/engine/voice/conversation/peer.ts";
import { decodePcm16, encodePcm16 } from "@/engine/voice/pcm.ts";
import { isLoopback, type NetworkActivity, watchNetwork } from "./network-watch.ts";

const LOOPBACK = "127.0.0.1";
const DATA_CHANNEL_LABEL = "events";
const TONE_FRAMES = 50;
const CONNECT_TIMEOUT_MILLISECONDS = 10_000;
const ARRIVAL_TIMEOUT_MILLISECONDS = 10_000;

export interface LoopbackResult {
  connectMilliseconds: number;
  answererReceived: number;
  returned: Float32Array;
  lost: number;
  texts: string[];
  network: NetworkActivity;
}

export function loopbackTone(): Float32Array {
  return Float32Array.from(
    { length: TONE_FRAMES * OPUS_FRAME_SAMPLES },
    (_, index) => 0.5 * Math.sin((2 * Math.PI * 440 * index) / OPUS_SAMPLE_RATE),
  );
}

function within<Value>(
  promise: Promise<Value>,
  milliseconds: number,
  what: string,
): Promise<Value> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`${what} did not happen in time`)), milliseconds).unref();
    }),
  ]);
}

/** The remote side: answers the offer, echoes each audio packet and speaks on the data channel. */
async function answer(
  offer: string,
): Promise<{ sdp: string; peer: RTCPeerConnection; received: () => number }> {
  const peer = new RTCPeerConnection({
    codecs: { audio: [useOPUS()] },
    iceServers: [],
    bundlePolicy: "max-bundle",
    iceUseIpv4: false,
    iceUseIpv6: false,
    iceAdditionalHostAddresses: [LOOPBACK],
    iceInterfaceAddresses: { udp4: LOOPBACK },
  });
  let received = 0;
  peer.onTrack.subscribe((track) => {
    track.onReceiveRtp.subscribe((rtp) => {
      received += 1;
      const sender = peer.getTransceivers()[0]?.sender;
      const header = new RtpHeader({
        sequenceNumber: rtp.header.sequenceNumber,
        timestamp: rtp.header.timestamp,
      });
      void sender?.sendRtp(new RtpPacket(header, rtp.payload));
    });
  });
  peer.onDataChannel.subscribe((channel) => {
    channel.stateChanged.subscribe((state) => {
      if (state === "open") channel.send("ready");
    });
  });
  await peer.setRemoteDescription({ type: "offer", sdp: offer });
  peer.getTransceivers()[0]?.setDirection("sendrecv");
  const local = await peer.createAnswer();
  for (const transport of peer.iceTransports) delete transport.connection.stunServer;
  await peer.setLocalDescription(local);
  if (peer.iceGatheringState !== "complete") {
    await peer.iceGatheringStateChange.watch((state) => state === "complete");
  }
  return { sdp: peer.localDescription?.sdp ?? "", peer, received: () => received };
}

async function exchangeTone(): Promise<Omit<LoopbackResult, "network">> {
  const started = performance.now();
  const peer = createVoicePeer({ dataChannelLabel: DATA_CHANNEL_LABEL, hostAddress: LOOPBACK });
  const texts: string[] = [];
  const jitter = new JitterBuffer(3);
  const returnedFrames: Float32Array[] = [];
  let everyFrameBack: () => void = () => {};
  const arrived = new Promise<void>((resolve) => {
    everyFrameBack = resolve;
  });
  const textArrived = new Promise<void>((resolve) => {
    peer.onText((text) => {
      texts.push(text);
      resolve();
    });
  });
  peer.onAudio((packet) => {
    jitter.push(packet.sequence, packet.payload);
    for (let due = jitter.pop(); due !== undefined; due = jitter.pop()) {
      returnedFrames.push(due ? decodePcm16(due) : new Float32Array(OPUS_FRAME_SAMPLES));
    }
    if (returnedFrames.length + jitter.held() >= TONE_FRAMES) everyFrameBack();
  });
  const remote = await answer(await peer.createOffer());
  try {
    await peer.applyAnswer(remote.sdp);
    await peer.connected(CONNECT_TIMEOUT_MILLISECONDS);
    const connectMilliseconds = performance.now() - started;
    await within(textArrived, ARRIVAL_TIMEOUT_MILLISECONDS, "the data channel message");
    const tone = loopbackTone();
    for (let frame = 0; frame < TONE_FRAMES; frame += 1) {
      const start = frame * OPUS_FRAME_SAMPLES;
      peer.sendAudio(encodePcm16(tone.subarray(start, start + OPUS_FRAME_SAMPLES)));
      await Bun.sleep(2);
    }
    await within(arrived, ARRIVAL_TIMEOUT_MILLISECONDS, "the returned tone");
    for (let due = jitter.pop(); due !== undefined; due = jitter.pop()) {
      returnedFrames.push(due ? decodePcm16(due) : new Float32Array(OPUS_FRAME_SAMPLES));
    }
    const returned = new Float32Array(returnedFrames.length * OPUS_FRAME_SAMPLES);
    for (const [index, frame] of returnedFrames.entries()) {
      returned.set(frame, index * OPUS_FRAME_SAMPLES);
    }
    return {
      connectMilliseconds,
      answererReceived: remote.received(),
      returned,
      lost: jitter.counts().lost,
      texts,
    };
  } finally {
    await peer.close();
    await remote.peer.close();
  }
}

/**
 * Two peers in one process over loopback: an offer with one Opus track and one data channel,
 * the answer, a 440 Hz tone sent as 20 ms frames, echoed back and put back in order.
 */
export async function runPeerLoopback(): Promise<LoopbackResult> {
  const { value, activity } = await watchNetwork(exchangeTone);
  return { ...value, network: activity };
}

export function toneErrorDecibels(returned: Float32Array): number {
  const tone = loopbackTone();
  let error = 0;
  let signal = 0;
  for (let index = 0; index < tone.length; index += 1) {
    error += ((returned[index] ?? 0) - (tone[index] ?? 0)) ** 2;
    signal += (tone[index] ?? 0) ** 2;
  }
  return 10 * Math.log10(error / signal);
}

if (import.meta.main) {
  const result = await runPeerLoopback();
  const errorDecibels = toneErrorDecibels(result.returned);
  const passed =
    result.answererReceived === TONE_FRAMES &&
    result.returned.length === TONE_FRAMES * OPUS_FRAME_SAMPLES &&
    errorDecibels < -60 &&
    result.texts.includes("ready") &&
    result.network.refused.length === 0 &&
    result.network.opened.length === 0 &&
    result.network.sentTo.every(isLoopback);
  console.log(
    JSON.stringify({
      passed,
      connectMilliseconds: Math.round(result.connectMilliseconds),
      answererReceived: result.answererReceived,
      returnedFrames: result.returned.length / OPUS_FRAME_SAMPLES,
      lost: result.lost,
      toneErrorDecibels: Math.round(errorDecibels),
      texts: result.texts,
      sentTo: [...new Set(result.network.sentTo)],
      boundTo: [...new Set(result.network.boundTo)],
      refused: result.network.refused,
      opened: result.network.opened,
    }),
  );
  process.exit(passed ? 0 : 1);
}
