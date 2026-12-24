import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { MICROPHONE_FRAME_MILLISECONDS } from "@/engine/providers/antigravity/conversation/session.ts";
import { MICROPHONE_SAMPLE_RATE } from "@/engine/providers/antigravity/conversation/wire.ts";
import {
  type CallPlaybackSetup,
  type ConversationAudioOptions,
  JITTER_DRAIN_MILLISECONDS,
  PCM_DRAIN_MILLISECONDS,
  PLAYBACK_QUEUE_LIMIT_MILLISECONDS,
  PLAYOUT_START_MILLISECONDS,
  type PlaybackTap,
  type ReplyPlaybackStats,
  startConversationAudio,
} from "@/engine/voice/conversation/audio.ts";
import { ECHO_TAIL_MILLISECONDS } from "@/engine/voice/conversation/duplex.ts";
import { FRAME_MILLISECONDS, OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import type { ReplyPlaybackDetail } from "@/engine/voice/conversation/playback-trace.ts";
import { decodePcm16 } from "@/engine/voice/pcm.ts";
import type { AudioDevice, AudioDirection } from "@/kernel/std/types/audio-device.ts";
import {
  builtOpusCodec,
  FakeAudioComponent,
  PLACEHOLDER_DEVICES,
  tone,
} from "./audio-component-fixture.ts";

/** Packets a reply holds before it starts playing. */
const START_PACKETS = PLAYOUT_START_MILLISECONDS / FRAME_MILLISECONDS;

interface Harness {
  sent: Uint8Array[];
  errors: string[];
  fallbacks: Array<{ direction: AudioDirection; device: AudioDevice }>;
  clock: { now: number };
  options: ConversationAudioOptions;
}

function harness(overrides: Partial<ConversationAudioOptions> = {}): Harness {
  const sent: Uint8Array[] = [];
  const errors: string[] = [];
  const fallbacks: Harness["fallbacks"] = [];
  const clock = { now: 0 };
  return {
    sent,
    errors,
    fallbacks,
    clock,
    options: {
      outgoing: { encoding: "opus" },
      send: (frame) => sent.push(frame),
      onDeviceFallback: (direction, device) => fallbacks.push({ direction, device }),
      onError: (message) => errors.push(message),
      onLost: (message) => errors.push(`lost: ${message}`),
      now: () => clock.now,
      playoutTimer: () => () => {},
      ...overrides,
    },
  };
}

function opusPacket(
  sequence: number,
  samples = tone(48_000, 20),
): { sequence: number; payload: Uint8Array } {
  return { sequence, payload: new Uint8Array(Float32Array.from(samples).buffer) };
}

describe("conversation audio: microphone path", () => {
  it("keeps the microphone closed until it is opened, and closes it at the source", async () => {
    const component = new FakeAudioComponent();
    const run = harness();
    const audio = await startConversationAudio(component, run.options);
    component.io.speak(tone(48_000, 100));
    expect(component.io.inputOpen).toBe(false);
    expect(run.sent).toEqual([]);
    audio.openMicrophone();
    expect(component.io.inputOpen).toBe(true);
    audio.closeMicrophone();
    expect(component.io.inputOpen).toBe(false);
  });

  it("sends one Opus packet per 20 ms frame whatever the device rate and chunking", async () => {
    const component = new FakeAudioComponent({ inputRate: 44_100 });
    const run = harness();
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();
    const second = tone(44_100, 1_000);
    for (let offset = 0; offset < second.length; offset += 441 + (offset % 7)) {
      component.io.speak(second.subarray(offset, offset + 441 + (offset % 7)));
    }
    expect(new Set(component.encodedFrameSizes)).toEqual(new Set([OPUS_FRAME_SAMPLES]));
    expect(run.sent.length).toBeGreaterThanOrEqual(49);
    expect(run.sent.length).toBeLessThanOrEqual(50);
  });

  it("sends PCM16 frames at the provider's rate and frame length", async () => {
    const component = new FakeAudioComponent();
    const run = harness({
      outgoing: { encoding: "pcm16", sampleRate: 16_000, frameMilliseconds: 40 },
    });
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();
    component.io.speak(tone(48_000, 400));
    expect(component.encodedFrameSizes).toEqual([]);
    expect(run.sent.map((frame) => frame.byteLength)).toEqual(Array(9).fill(640 * 2));
    const samples = decodePcm16(run.sent[4] ?? new Uint8Array());
    const peak = samples.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
    expect(peak).toBeGreaterThan(0.45);
  });

  it("writes nowhere but the sink and the speaker", async () => {
    const writes = [
      spyOn(fs, "writeFileSync"),
      spyOn(fs, "appendFileSync"),
      spyOn(fs, "writeSync"),
      spyOn(fsPromises, "writeFile"),
      spyOn(fsPromises, "appendFile"),
      spyOn(process.stdout, "write"),
      spyOn(process.stderr, "write"),
    ];
    try {
      const component = new FakeAudioComponent();
      const run = harness();
      const audio = await startConversationAudio(component, run.options);
      audio.openMicrophone();
      component.io.speak(tone(48_000, 200));
      for (let sequence = 0; sequence < 5; sequence += 1) audio.receiveOpus(opusPacket(sequence));
      audio.receivePcm16(new Uint8Array(960), 24_000);
      audio.close();
      expect(run.sent.length).toBe(10);
      expect(writes.map((spy) => spy.mock.calls.length)).toEqual(Array(writes.length).fill(0));
    } finally {
      for (const spy of writes) spy.mockRestore();
    }
  });
});

describe("conversation audio: duplex and the echo canceller", () => {
  it("runs full duplex with the canceller by default: heard while the model speaks", async () => {
    const component = new FakeAudioComponent({ cancellerAvailable: true });
    const run = harness();
    const audio = await startConversationAudio(component, run.options);
    expect(component.io.request.echoCancellation).toBe(true);
    expect(audio.duplex).toEqual({
      requested: "full",
      microphoneDuringPlayback: true,
      echoCancellation: true,
      fellBackToHalf: false,
    });
    audio.openMicrophone();
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1)
      audio.receiveOpus(opusPacket(sequence));
    expect(audio.isPlaying()).toBe(true);
    component.io.speak(tone(48_000, 100));
    expect(run.sent.length).toBe(5);
  });

  it("falls back to half duplex without a canceller and says so", async () => {
    const component = new FakeAudioComponent({ cancellerAvailable: false });
    const run = harness();
    const audio = await startConversationAudio(component, run.options);
    expect(audio.duplex).toEqual({
      requested: "full",
      microphoneDuringPlayback: false,
      echoCancellation: false,
      fellBackToHalf: true,
    });
    audio.openMicrophone();
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1)
      audio.receiveOpus(opusPacket(sequence));
    component.io.speak(tone(48_000, 100));
    expect(run.sent).toEqual([]);
  });

  it("closes a half-duplex microphone while playback is audible and for the tail after", async () => {
    const component = new FakeAudioComponent();
    const run = harness({ duplex: "half" });
    const audio = await startConversationAudio(component, run.options);
    expect(component.io.request.echoCancellation).toBe(false);
    audio.openMicrophone();
    component.io.speak(tone(48_000, 40));
    expect(run.sent.length).toBe(2);

    for (let sequence = 0; sequence < START_PACKETS; sequence += 1)
      audio.receiveOpus(opusPacket(sequence));
    component.io.speak(tone(48_000, 100));
    expect(run.sent.length).toBe(2);

    component.io.drain();
    run.clock.now = 1_000;
    component.io.speak(tone(48_000, 20));
    run.clock.now = 1_000 + ECHO_TAIL_MILLISECONDS - 1;
    component.io.speak(tone(48_000, 20));
    expect(run.sent.length).toBe(2);
    run.clock.now = 1_000 + ECHO_TAIL_MILLISECONDS;
    component.io.speak(tone(48_000, 20));
    expect(run.sent.length).toBe(3);
  });

  it("reopens half duplex after the echo tail even when silent packets keep coming", async () => {
    const component = new FakeAudioComponent();
    const run = harness({ duplex: "half" });
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();
    const quiet = new Float32Array(OPUS_FRAME_SAMPLES);
    const speech = tone(48_000, FRAME_MILLISECONDS);
    let sequence = 0;
    for (let i = 0; i < START_PACKETS; i++) audio.receiveOpus(opusPacket(sequence++));
    for (let i = 0; i < START_PACKETS; i++) audio.receiveOpus(opusPacket(sequence++, quiet));
    component.io.speak(speech);
    expect(run.sent).toHaveLength(0);
    component.io.play(START_PACKETS * OPUS_FRAME_SAMPLES);
    for (let elapsed = 0; elapsed < ECHO_TAIL_MILLISECONDS; elapsed += FRAME_MILLISECONDS) {
      run.clock.now = elapsed;
      component.io.speak(speech);
      audio.receiveOpus(opusPacket(sequence++, quiet));
      component.io.play(OPUS_FRAME_SAMPLES);
    }
    expect(run.sent).toHaveLength(0);
    expect(component.io.queuedSamples()).toBe(START_PACKETS * OPUS_FRAME_SAMPLES);
    run.clock.now = ECHO_TAIL_MILLISECONDS;
    component.io.speak(speech);
    expect(run.sent).toHaveLength(1);
    audio.receiveOpus(opusPacket(sequence));
    component.io.speak(speech);
    expect(run.sent).toHaveLength(1);
    await audio.close();
  });

  it("keeps the headphones microphone open without asking for a canceller", async () => {
    const component = new FakeAudioComponent({ cancellerAvailable: true });
    const run = harness({ duplex: "headphones" });
    const audio = await startConversationAudio(component, run.options);
    expect(component.io.request.echoCancellation).toBe(false);
    expect(audio.duplex.microphoneDuringPlayback).toBe(true);
    audio.openMicrophone();
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1)
      audio.receiveOpus(opusPacket(sequence));
    component.io.speak(tone(48_000, 60));
    expect(run.sent.length).toBe(3);
  });
});

describe("conversation audio: playback", () => {
  it("plays Opus through the jitter buffer in sequence order, concealing a lost packet", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);
    for (const sequence of [1, 0, 2, 4, 5, 6]) audio.receiveOpus(opusPacket(sequence));
    const order = component.decodedPackets.map((packet) => (packet ? "packet" : "lost"));
    expect(order).toEqual(["packet", "packet", "packet", "lost", "packet", "packet", "packet"]);
    expect(component.io.queuedSamples()).toBe(7 * OPUS_FRAME_SAMPLES);
  });

  it("skips a packet too short to carry audio instead of concealing it", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);
    for (const sequence of [0, 1, 2]) audio.receiveOpus(opusPacket(sequence));
    audio.receiveOpus({ sequence: 3, payload: new Uint8Array(0) });
    audio.receiveOpus({ sequence: 4, payload: Uint8Array.of(0xfc) });
    for (const sequence of [5, 6]) audio.receiveOpus(opusPacket(sequence));
    expect(component.decodedPackets.every((packet) => packet !== null && packet.length >= 2)).toBe(
      true,
    );
    expect(component.decodedPackets).toHaveLength(5);
  });

  it("plays the end of speech held behind a lost packet once the packets stop, concealing it", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);
    for (const sequence of [0, 1, 2, 3, 4, 6, 7]) audio.receiveOpus(opusPacket(sequence));
    expect(component.decodedPackets).toHaveLength(5);
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 40);
    expect(component.decodedPackets.map((packet) => (packet ? "packet" : "lost"))).toEqual([
      ...Array(5).fill("packet"),
      "lost",
      "packet",
      "packet",
    ]);
    audio.close();
  });

  it("resamples 24 kHz PCM16 to the speaker's rate", async () => {
    const component = new FakeAudioComponent({ outputRate: 48_000 });
    const audio = await startConversationAudio(component, harness().options);
    const pcm = new Uint8Array(24_000 * 2 * 0.5);
    audio.receivePcm16(pcm, 24_000);
    expect(Math.abs(component.io.queuedSamples() - 24_000)).toBeLessThan(64);
  });

  it("empties the speaker before dropPlayback returns and ignores audio until accepted", async () => {
    const component = new FakeAudioComponent();
    const run = harness({ duplex: "half" });
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();
    for (let sequence = 0; sequence < 100; sequence += 1) audio.receiveOpus(opusPacket(sequence));
    expect(audio.isPlaying()).toBe(true);
    const started = performance.now();
    audio.dropPlayback();
    expect(performance.now() - started).toBeLessThan(5);
    expect(component.io.queuedSamples()).toBe(0);
    expect(audio.isPlaying()).toBe(false);

    audio.receiveOpus(opusPacket(100));
    audio.receivePcm16(new Uint8Array(960), 24_000);
    expect(component.io.queuedSamples()).toBe(0);
    component.io.speak(tone(48_000, 20));
    expect(run.sent.length).toBe(1);

    audio.acceptPlayback();
    for (let sequence = 200; sequence < 200 + START_PACKETS; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence));
    }
    expect(component.io.queuedSamples()).toBe(START_PACKETS * OPUS_FRAME_SAMPLES);
  });

  it("catches up on a sustained Opus pause without skipping queued or quiet speech", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);
    const quiet = new Float32Array(OPUS_FRAME_SAMPLES).fill(1 / 32_768);
    const soft = new Float32Array(OPUS_FRAME_SAMPLES).fill(2 / 32_768);
    let sequence = 0;
    for (let i = 0; i < START_PACKETS; i++) audio.receiveOpus(opusPacket(sequence++, soft));
    for (let i = 0; i < 50; i++) audio.receiveOpus(opusPacket(sequence++, quiet));
    expect(component.io.queuedSamples()).toBe((START_PACKETS + 50) * OPUS_FRAME_SAMPLES);
    expect(
      component.io.play(START_PACKETS * OPUS_FRAME_SAMPLES).every((n) => n === soft[0]),
    ).toBeTrue();
    for (let i = 0; i < 80; i++) {
      component.io.play(OPUS_FRAME_SAMPLES);
      audio.receiveOpus(opusPacket(sequence++, quiet));
    }
    const remaining = component.io.queuedSamples();
    expect(remaining).toBe((START_PACKETS + 1) * OPUS_FRAME_SAMPLES);
    audio.receiveOpus(opusPacket(sequence++, soft));
    component.io.play(remaining);
    expect(component.io.play(OPUS_FRAME_SAMPLES)).toEqual(soft);
    expect(component.io.clears).toBe(0);
    expect(audio.counts().overflowed).toBe(0);
    await audio.close();
  });

  it("never queues past its bound and counts what it refused", async () => {
    const component = new FakeAudioComponent({ outputRate: 48_000 });
    const audio = await startConversationAudio(component, harness().options);
    const limit = (PLAYBACK_QUEUE_LIMIT_MILLISECONDS * 48_000) / 1000;
    const second = new Uint8Array(48_000 * 2);
    for (let index = 0; index < PLAYBACK_QUEUE_LIMIT_MILLISECONDS / 1000 + 2; index += 1) {
      audio.receivePcm16(second, 48_000);
    }
    expect(component.io.queuedSamples()).toBe(limit);
    expect(audio.counts().overflowed).toBe(2 * 48_000);
  });

  it("releases both devices on close and does nothing after", async () => {
    const component = new FakeAudioComponent();
    const run = harness();
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();
    audio.close();
    audio.close();
    expect(component.io.stopped).toBe(true);
    audio.openMicrophone();
    audio.receiveOpus(opusPacket(0));
    expect(component.io.inputOpen).toBe(false);
    expect(audio.isPlaying()).toBe(false);
    expect(audio.playbackLevel()).toBe(0);
  });

  it("waits to resolve whenPlaybackDrained until jitter buffer and speaker queue both empty", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(
      component,
      harness({ playbackDrainPollMilliseconds: 10 }).options,
    );

    await audio.whenPlaybackDrained();

    for (let sequence = 0; sequence < START_PACKETS; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence));
    }
    expect(component.io.queuedSamples()).toBeGreaterThan(0);

    let drained = false;
    const wait = audio.whenPlaybackDrained().then(() => {
      drained = true;
    });
    await Bun.sleep(30);
    expect(drained).toBe(false);

    component.io.play(component.io.queuedSamples());
    await wait;
    expect(drained).toBe(true);

    audio.receiveOpus(opusPacket(10));
    expect(component.io.queuedSamples()).toBe(0);
    let tailDrained = false;
    const tailWait = audio.whenPlaybackDrained().then(() => {
      tailDrained = true;
    });
    await Bun.sleep(40);
    expect(tailDrained).toBe(false);
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 20);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);
    expect(tailDrained).toBe(false);

    component.io.play(component.io.queuedSamples());
    await tailWait;
    expect(tailDrained).toBe(true);

    for (let sequence = 20; sequence < 24; sequence += 1) audio.receiveOpus(opusPacket(sequence));
    const droppedWait = audio.whenPlaybackDrained();
    audio.dropPlayback();
    await droppedWait;
    audio.close();
  });
});

describe("conversation audio: each voice's level", () => {
  /** A tone whose RMS is `rms`, so its level is five times that. */
  function quiet(milliseconds: number, rms: number, sampleRate = 48_000): Float32Array {
    return tone(sampleRate, milliseconds).map((sample) => sample * rms * 2 * Math.SQRT2);
  }

  it("measures the microphone on the frames sent, over the last 40 ms, and 0 once muted", async () => {
    const component = new FakeAudioComponent();
    const run = harness({
      outgoing: { encoding: "pcm16", sampleRate: 48_000, frameMilliseconds: 20 },
    });
    const audio = await startConversationAudio(component, run.options);
    expect(audio.levels()).toEqual({ microphone: 0, output: 0 });
    audio.openMicrophone();

    component.io.speak(quiet(20, 0.04));
    expect(run.sent).toHaveLength(1);
    expect(audio.levels().microphone).toBeCloseTo(0.2, 2);
    component.io.speak(quiet(20, 0.1));
    expect(audio.levels().microphone).toBeCloseTo(5 * Math.sqrt((0.04 ** 2 + 0.1 ** 2) / 2), 2);
    component.io.speak(quiet(20, 0.1));
    expect(audio.levels().microphone).toBeCloseTo(0.5, 2);
    component.io.speak(quiet(20, 0.5));
    expect(audio.levels().microphone).toBe(1);

    component.io.speak(new Float32Array(960));
    component.io.speak(new Float32Array(960));
    expect(audio.levels().microphone).toBe(0);

    component.io.speak(quiet(20, 0.1));
    expect(audio.levels().microphone).toBeCloseTo(5 * Math.sqrt(0.1 ** 2 / 2), 2);
    audio.closeMicrophone();
    expect(audio.levels().microphone).toBe(0);
  });

  for (const [name, outgoing] of [
    ["Opus at 48 kHz in 20 ms packets", { encoding: "opus" }],
    [
      "PCM16 at 16 kHz in 40 ms frames",
      {
        encoding: "pcm16",
        sampleRate: MICROPHONE_SAMPLE_RATE,
        frameMilliseconds: MICROPHONE_FRAME_MILLISECONDS,
      },
    ],
  ] as const) {
    it(`measures the microphone the same way for a provider taking ${name}`, async () => {
      const component = new FakeAudioComponent();
      const run = harness({ outgoing });
      const audio = await startConversationAudio(component, run.options);
      audio.openMicrophone();
      for (let chunk = 0; chunk < 10; chunk += 1) component.io.speak(quiet(20, 0.08));
      expect(run.sent.length).toBeGreaterThan(0);
      expect(audio.levels().microphone).toBeCloseTo(0.4, 2);
      for (let chunk = 0; chunk < 10; chunk += 1) component.io.speak(new Float32Array(960));
      expect(audio.levels().microphone).toBeLessThan(0.005);
    });
  }

  it("counts frames the echo gate holds back as silence: the provider heard nothing", async () => {
    const component = new FakeAudioComponent();
    const run = harness({ duplex: "half" });
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();
    component.io.speak(quiet(40, 0.1));
    expect(audio.levels().microphone).toBeCloseTo(0.5, 2);
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1)
      audio.receiveOpus(opusPacket(sequence));
    component.io.speak(quiet(40, 0.1));
    expect(run.sent).toHaveLength(2);
    expect(audio.levels().microphone).toBe(0);
  });

  it("measures the model's voice when the speaker plays it, not when it arrives", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);
    const loud = quiet(100, 0.08, 24_000);
    const pcm = new Uint8Array(new Int16Array(loud.map((sample) => sample * 32_767)).buffer);
    audio.receivePcm16(pcm, 24_000);
    expect(component.io.queuedSamples()).toBeGreaterThan(4_000);
    expect(audio.levels().output).toBe(0);

    component.io.play(480);
    expect(audio.levels().output).toBeCloseTo(0.4, 1);
    component.io.play(component.io.queuedSamples());
    component.io.play(240);
    expect(audio.levels().output).toBe(0);

    audio.receivePcm16(pcm, 24_000);
    component.io.play(480);
    expect(audio.levels().output).toBeGreaterThan(0.3);
    audio.dropPlayback();
    expect(audio.levels().output).toBe(0);
    audio.close();
    expect(audio.levels()).toEqual({ microphone: 0, output: 0 });
  });
});

describe("conversation audio: devices", () => {
  it("lists devices and opens the ones named", async () => {
    const component = new FakeAudioComponent();
    expect(await component.listDevices()).toEqual(PLACEHOLDER_DEVICES);
    await startConversationAudio(
      component,
      harness({ devices: { input: "input-headset", output: "output-headset" } }).options,
    );
    expect(component.io.request).toMatchObject({
      input: "input-headset",
      output: "output-headset",
    });
  });

  it("opens the system defaults when no device is named", async () => {
    const component = new FakeAudioComponent();
    await startConversationAudio(component, harness().options);
    expect(component.io.request.input).toBeUndefined();
    expect(component.io.request.output).toBeUndefined();
  });

  it("reports a device that went away and the default it continues on", async () => {
    const component = new FakeAudioComponent();
    const run = harness({ devices: { output: "output-headset" } });
    await startConversationAudio(component, run.options);
    component.io.loseDevice("output");
    expect(run.fallbacks).toEqual([
      {
        direction: "output",
        device: { id: "output-default", name: "Built-in Speakers", isDefault: true },
      },
    ]);
  });

  it("stops the devices it opened when setup fails after opening them", async () => {
    const component = new FakeAudioComponent();
    await expect(
      startConversationAudio(
        component,
        harness({ outgoing: { encoding: "pcm16", sampleRate: 16_000, frameMilliseconds: 0 } })
          .options,
      ),
    ).rejects.toThrow();
    expect(component.io.stopped).toBe(true);
  });
});

const codec = builtOpusCodec();

describe.skipIf(!codec)("conversation audio: with the built Opus codec", () => {
  function correlationAtBestDelay(original: Float32Array, played: Float32Array): number {
    let best = -1;
    for (let delay = 0; delay < 960; delay += 1) {
      let cross = 0;
      let left = 0;
      let right = 0;
      for (let index = 0; index + delay < played.length && index < original.length; index += 1) {
        const a = original[index] ?? 0;
        const b = played[index + delay] ?? 0;
        cross += a * b;
        left += a * a;
        right += b * b;
      }
      best = Math.max(best, cross / Math.sqrt(left * right || 1));
    }
    return best;
  }

  it("carries a microphone tone through encoder, jitter buffer and decoder to the speaker", async () => {
    const sender = new FakeAudioComponent({ inputRate: 44_100, ...(codec ? { codec } : {}) });
    const receiver = new FakeAudioComponent({ outputRate: 44_100, ...(codec ? { codec } : {}) });
    const packets: Uint8Array[] = [];
    const sending = await startConversationAudio(
      sender,
      harness({ send: (packet) => packets.push(packet) }).options,
    );
    const receiving = await startConversationAudio(receiver, harness().options);
    sending.openMicrophone();
    const spoken = tone(44_100, 1_000);
    for (let offset = 0; offset < spoken.length; offset += 441) {
      sender.io.speak(spoken.subarray(offset, offset + 441));
    }
    expect(packets.length).toBeGreaterThanOrEqual(49);
    expect(packets.every((packet) => packet.byteLength > 0 && packet.byteLength < 400)).toBe(true);
    for (const [index, packet] of packets.entries()) {
      receiving.receiveOpus({ sequence: index, payload: packet });
    }
    const played = receiver.io.drain();
    expect(Math.abs(played.length - packets.length * 882)).toBeLessThan(882 * 4);
    const middle = (samples: Float32Array) => samples.subarray(4_410, 4_410 + 30_000);
    const energy = (samples: Float32Array) =>
      samples.reduce((total, sample) => total + sample * sample, 0) / samples.length;
    const ratio = energy(middle(played)) / energy(middle(spoken));
    expect(ratio).toBeGreaterThan(0.7);
    expect(ratio).toBeLessThan(1.3);
    expect(correlationAtBestDelay(middle(spoken), played.subarray(4_410))).toBeGreaterThan(0.9);
  });
});

/** One reply played against the clock: packets arrive, the speaker plays, the playout is checked. */
async function replyOnClock() {
  const component = new FakeAudioComponent();
  const reports: ReplyPlaybackStats[] = [];
  const details: ReplyPlaybackDetail[] = [];
  let check: () => void = () => {};
  const run = harness({
    playoutTimer: (tick) => {
      check = tick;
      return () => {
        check = () => {};
      };
    },
    reportPlayback: (stats, detail) => {
      reports.push(stats);
      details.push(detail);
    },
  });
  const audio = await startConversationAudio(component, run.options);
  const samplesPerMs = 48;
  return {
    component,
    audio,
    reports,
    details,
    clock: run.clock,
    /** The playout is checked once, however late. */
    check: () => check(),
    arrive(...sequences: number[]) {
      for (const sequence of sequences) audio.receiveOpus(opusPacket(sequence));
    },
    /** The speaker plays `ms` of audio while the playout is checked every 10 ms. */
    elapse(ms: number) {
      for (let step = 0; step < ms; step += 10) {
        run.clock.now += 10;
        component.io.play(10 * samplesPerMs);
        check();
      }
    },
  };
}

describe("conversation audio: playout against the clock", () => {
  it("holds 100 ms before a reply plays, so a burst arriving 80 ms late leaves no gap", async () => {
    const reply = await replyOnClock();
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1) {
      reply.arrive(sequence);
      if (sequence < START_PACKETS - 1) reply.elapse(20);
    }
    reply.elapse(80);
    reply.arrive(5, 6, 7, 8);
    reply.elapse(80);
    reply.audio.close();
    expect(reply.reports).toHaveLength(1);
    expect(reply.reports[0]).toMatchObject({ ended: "closed", packets: 9, underruns: 0 });
    expect(reply.reports[0]?.startLatencyMs).toBeLessThanOrEqual(PLAYOUT_START_MILLISECONDS);
  });

  it("counts a gap heard when a stall outlasts what is held and the reply goes on", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(160);
    reply.arrive(5, 6, 7, 8, 9);
    reply.audio.close();
    expect(reply.reports[0]).toMatchObject({ underruns: 1, minQueuedMs: 0, maxQueuedMs: 90 });
  });

  it("conceals a packet lost mid-reply before the speaker runs dry", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(40);
    reply.arrive(6, 7);
    reply.elapse(60);
    expect(reply.component.decodedPackets.map((packet) => (packet ? "packet" : "lost"))).toEqual([
      ...Array(5).fill("packet"),
      "lost",
      "packet",
      "packet",
    ]);
    reply.arrive(8, 9);
    reply.audio.close();
    expect(reply.reports[0]).toMatchObject({
      underruns: 0,
      concealedUnderrun: 1,
      concealedLost: 1,
    });
    // Packet 6 was already waiting behind missing packet 5, so recovery used in-band FEC from packet 6.
    expect(reply.component.fecPackets).toHaveLength(1);
  });

  it("uses in-band FEC from the next packet on a 1-packet gap and falls back to PLC when consecutive packets are lost", async () => {
    const reply = await replyOnClock();
    // Arrive 0..4 (start), drop 5 (6,7,8 force pop of 5 with 6 in pending -> FEC from 6),
    // then drop 9 and 10 (11,12,13 force pop of 9 without 10 -> PLC, then pop of 10 with 11 -> FEC from 11).
    reply.arrive(0, 1, 2, 3, 4, 6, 7, 8, 11, 12, 13);
    reply.audio.close();
    expect(reply.reports[0]).toMatchObject({ concealedLost: 3 });
    expect(reply.component.fecPackets).toHaveLength(2);
  });

  it("conceals a packet lost at the end of a reply and reports the reply once its packets stop", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4, 6, 7);
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 40);
    expect(reply.reports).toEqual([
      expect.objectContaining({ ended: "drained", packets: 7, concealedLost: 1, skippedGaps: 0 }),
    ]);
    reply.audio.close();
    expect(reply.reports).toHaveLength(1);
  });

  it("marks a reply's first burst as its start and every later write as continuing it", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(20);
    reply.arrive(5);
    expect(reply.component.io.continuing).toEqual([...Array(START_PACKETS).fill(false), true]);
    reply.audio.close();
  });

  it("marks a PCM16 reply's first chunk as its start, later chunks as continuing, and resets after drain or drop", async () => {
    const component = new FakeAudioComponent({ outputRate: 24_000 });
    const audio = await startConversationAudio(component, harness().options);
    const chunk = new Uint8Array(480);

    audio.receivePcm16(chunk, 24_000);
    audio.receivePcm16(chunk, 24_000);
    audio.receivePcm16(chunk, 24_000);
    expect(component.io.continuing).toEqual([false, true, true]);

    await Bun.sleep(PCM_DRAIN_MILLISECONDS + 40);
    audio.receivePcm16(chunk, 24_000);
    audio.receivePcm16(chunk, 24_000);
    expect(component.io.continuing).toEqual([false, true, true, false, true]);

    audio.dropPlayback();
    audio.acceptPlayback();
    audio.receivePcm16(chunk, 24_000);
    audio.receivePcm16(chunk, 24_000);
    expect(component.io.continuing).toEqual([false, true, true, false, true, false, true]);
    audio.close();
  });

  it("does not end a reply whose packets were waiting while the drain timer ran late", async () => {
    const reply = await replyOnClock();
    const waiting = [5, 6, 7];
    const setTimer = globalThis.setTimeout;
    // A busy event loop handles the packets already waiting on the socket only after the
    // timers that came due meanwhile.
    const lateTimer = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) =>
      setTimer(() => {
        run();
        if (ms === JITTER_DRAIN_MILLISECONDS) reply.arrive(...waiting.splice(0));
      }, ms)) as unknown as typeof setTimeout);
    try {
      reply.arrive(0, 1, 2, 3, 4);
      Bun.sleepSync(JITTER_DRAIN_MILLISECONDS + 30);
      await Bun.sleep(2 * JITTER_DRAIN_MILLISECONDS + 60);
    } finally {
      lateTimer.mockRestore();
    }
    expect(reply.reports).toEqual([expect.objectContaining({ ended: "drained", packets: 8 })]);
    reply.audio.close();
  });

  it("ends a reply whose packets stopped once, and only after the drain interval", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS - 40);
    expect(reply.reports).toEqual([]);
    await Bun.sleep(3 * JITTER_DRAIN_MILLISECONDS);
    expect(reply.reports).toEqual([expect.objectContaining({ ended: "drained", packets: 5 })]);
    reply.audio.close();
  });
});

/** A 20 ms packet at its place in an RTP stream that ticks 960 samples a frame. */
function rtpPacket(sequence: number, extraFrames = 0, payloadBytes?: number) {
  const packet = opusPacket(sequence);
  return {
    sequence,
    timestamp: (sequence + extraFrames) * OPUS_FRAME_SAMPLES,
    payload: payloadBytes === undefined ? packet.payload : new Uint8Array(payloadBytes).fill(0xfc),
  };
}

describe("conversation audio: how a reply's packets and playout are told", () => {
  it("tells the packet lengths, the short run and where normal packets resumed, the gap, the jump and the late packet", async () => {
    const reply = await replyOnClock();
    const arriveAt = (ms: number, packet: ReturnType<typeof rtpPacket>) => {
      reply.elapse(ms - reply.clock.now);
      reply.audio.receiveOpus(packet);
    };
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1) {
      arriveAt(sequence * 20, rtpPacket(sequence));
    }
    arriveAt(100, rtpPacket(5, 0, 1));
    arriveAt(120, rtpPacket(6, 0, 1));
    arriveAt(140, rtpPacket(7, 5));
    arriveAt(160, rtpPacket(9, 5));
    arriveAt(180, rtpPacket(10, 5));
    arriveAt(200, rtpPacket(8, 5));
    reply.audio.close();
    const detail = reply.details[0];
    const normalBytes = rtpPacket(0).payload.length;
    expect(detail?.payloadBytes).toMatchObject({
      count: 11,
      belowMinimum: 2,
      min: 1,
      median: normalBytes,
      max: normalBytes,
      histogram: { "<=1": 2, ">512": 9 },
    });
    expect(detail?.shortPackets).toEqual({
      count: 2,
      runs: { count: 1, entries: [{ atMs: 100, packets: 2, resumedAtMs: 140 }], omitted: 0 },
    });
    expect(detail?.timestampJumps.entries).toEqual([{ atMs: 140, frames: 5 }]);
    expect(detail?.sequenceGaps.entries).toEqual([{ atMs: 160, missing: 1 }]);
    expect(detail?.outOfOrder.entries).toEqual([200]);
    expect(Date.parse(detail?.endedAt ?? "") - Date.parse(detail?.startedAt ?? "")).toBe(200);
    expect(detail?.startOffsetMs).toBe(0);
    expect(detail?.durationMs).toBe(200);
  });

  it("tells each stretch the speaker ran dry, from when it emptied to when audio reached it again", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(160);
    reply.arrive(5, 6, 7, 8, 9);
    reply.audio.close();
    const detail = reply.details[0];
    expect(detail?.dryPeriods.entries).toEqual([{ atMs: 100, durationMs: 60 }]);
    expect(detail?.queueMs).toMatchObject({ min: 0, max: 90 });
    expect(detail?.firstSampleAtMs).toBe(0);
    expect(detail?.lastSampleAtMs).toBe(160);
  });

  it("tells the longest wait between two checks of the playout, and where it began", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(30);
    reply.clock.now += 70;
    reply.component.io.play(70 * 48);
    reply.check();
    reply.elapse(20);
    reply.audio.close();
    expect(reply.details[0]?.tickGap).toEqual({ longestMs: 70, atMs: 30 });
  });

  it("tells where a lost packet was concealed", async () => {
    const reply = await replyOnClock();
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(40);
    reply.arrive(6, 7);
    reply.elapse(60);
    reply.audio.close();
    expect(reply.details[0]?.concealed).toEqual({ count: 1, entries: [70], omitted: 0 });
  });
});

describe("conversation audio: how a call plays", () => {
  it("tells the device, rates, duplex and resampling once, when the first audio arrives", async () => {
    const component = new FakeAudioComponent({ outputRate: 44_100 });
    const calls: CallPlaybackSetup[] = [];
    const run = harness({
      devices: { output: "output-headset" },
      duplex: "full",
      reportCall: (call) => calls.push(call),
    });
    const audio = await startConversationAudio(component, run.options);
    expect(calls).toEqual([]);
    audio.receiveOpus(opusPacket(0));
    audio.receiveOpus(opusPacket(1));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      incoming: { encoding: "opus", sampleRate: 48_000 },
      output: {
        requestedId: "output-headset",
        device: { id: "output-headset", name: "Headset" },
        sampleRate: 44_100,
      },
      input: { sampleRate: 48_000 },
      duplex: { requested: "full", echoCancellation: true },
      resampler: { sourceRate: 48_000, targetRate: 44_100, passthrough: false },
    });
    expect(Date.parse(calls[0]?.startedAt ?? "")).not.toBeNaN();
  });

  it("names the system default output when none was asked for, and a pass-through when the rates match", async () => {
    const calls: CallPlaybackSetup[] = [];
    const run = harness({ reportCall: (call) => calls.push(call) });
    const audio = await startConversationAudio(new FakeAudioComponent(), run.options);
    audio.receivePcm16(new Uint8Array(480), 24_000);
    expect(calls[0]).toMatchObject({
      incoming: { encoding: "pcm16", sampleRate: 24_000 },
      output: { requestedId: null, device: { id: "output-default", name: "Built-in Speakers" } },
      resampler: { sourceRate: 24_000, targetRate: 48_000, passthrough: false },
    });
  });
});

interface Push {
  samples: Float32Array;
  atMs: number;
  afterSilence: boolean;
  refused: number;
}

async function tapped() {
  const pushes: Push[] = [];
  const clearedAt: number[] = [];
  let closed = false;
  const tap: PlaybackTap = {
    pushed: (samples, push) => pushes.push({ samples: samples.slice(), ...push }),
    cleared: (atMs) => clearedAt.push(atMs),
    close: async () => {
      closed = true;
    },
  };
  const opened: Array<{ sampleRate: number; startedAt: string }> = [];
  const component = new FakeAudioComponent({ outputRate: 24_000 });
  const run = harness({
    openPlaybackTap: (output) => {
      opened.push(output);
      return tap;
    },
  });
  const audio = await startConversationAudio(component, run.options);
  return { audio, component, run, pushes, clearedAt, opened, isClosed: () => closed };
}

describe("conversation audio: the tap on what the speaker is given", () => {
  it("is given exactly the samples the speaker queued, resampled and in order", async () => {
    const { audio, component, pushes, opened } = await tapped();
    for (let sequence = 0; sequence < START_PACKETS + 2; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence));
    }
    expect(opened).toEqual([{ sampleRate: 24_000, startedAt: expect.any(String) }]);
    const queued = component.io.drain();
    const given = new Float32Array(pushes.reduce((total, push) => total + push.samples.length, 0));
    let offset = 0;
    for (const push of pushes) {
      given.set(push.samples, offset);
      offset += push.samples.length;
    }
    expect(queued.length).toBeGreaterThan(0);
    expect(Buffer.from(given.buffer).equals(Buffer.from(queued.buffer))).toBe(true);
  });

  it("marks a push onto an empty queue as after silence, and the rest as continuing", async () => {
    const { audio, component, pushes } = await tapped();
    audio.receivePcm16(new Uint8Array(480), 24_000);
    audio.receivePcm16(new Uint8Array(480), 24_000);
    component.io.play(component.io.queuedSamples());
    audio.receivePcm16(new Uint8Array(480), 24_000);
    expect(pushes.map((push) => push.afterSilence)).toEqual([true, false, true]);
  });

  it("is told what the full queue turned away, and gets only the samples that fit", async () => {
    const { audio, pushes } = await tapped();
    const limit = (PLAYBACK_QUEUE_LIMIT_MILLISECONDS * 24_000) / 1000;
    audio.receivePcm16(new Uint8Array(limit * 2), 24_000);
    audio.receivePcm16(new Uint8Array(480), 24_000);
    expect(pushes[0]?.samples.length).toBe(limit);
    expect(pushes[1]).toMatchObject({ refused: 240 });
    expect(pushes[1]?.samples.length).toBe(0);
  });

  it("is told when playback is dropped and when the call closes", async () => {
    const { audio, clearedAt, isClosed } = await tapped();
    audio.dropPlayback();
    expect(clearedAt).toHaveLength(1);
    expect(isClosed()).toBe(false);
    audio.close();
    expect(isClosed()).toBe(true);
  });
});

describe("conversation audio: local playback speed", () => {
  it("bypasses time-scaling at 1x with bit-identical speaker samples", async () => {
    const baselineComponent = new FakeAudioComponent();
    const baseline = await startConversationAudio(baselineComponent, harness().options);

    const unityComponent = new FakeAudioComponent();
    const unity = await startConversationAudio(
      unityComponent,
      harness({ playbackSpeed: 1 }).options,
    );

    for (let sequence = 0; sequence < 20; sequence += 1) {
      const packet = opusPacket(sequence, tone(48_000, 20));
      baseline.receiveOpus(packet);
      unity.receiveOpus(packet);
    }

    const baseSamples = baselineComponent.io.drain();
    const unitySamples = unityComponent.io.drain();
    expect(unitySamples.length).toBe(baseSamples.length);
    expect(Buffer.from(unitySamples.buffer).equals(Buffer.from(baseSamples.buffer))).toBe(true);
    baseline.close();
    unity.close();
  });

  it("scales Opus playback duration, flushes the tail on drain, and updates trace durations", async () => {
    const component = new FakeAudioComponent();
    const reports: Array<{ stats: ReplyPlaybackStats; detail: ReplyPlaybackDetail }> = [];
    let checkPlayout: () => void = () => {};
    const run = harness({
      playbackSpeed: 1.5,
      playbackDrainPollMilliseconds: 10,
      playoutTimer: (check) => {
        checkPlayout = check;
        return () => {
          checkPlayout = () => {};
        };
      },
      reportPlayback: (stats, detail) => reports.push({ stats, detail }),
    });
    const audio = await startConversationAudio(component, run.options);

    // 100 packets = 2.0 s of 48 kHz audio; at 1.5x expect ~1.333 s (~64,000 samples).
    for (let sequence = 0; sequence < 100; sequence += 1) {
      run.clock.now = sequence * 20;
      audio.receiveOpus(opusPacket(sequence, tone(48_000, 20)));
      if (sequence === 50) checkPlayout();
    }

    // Drain promise stays pending while timeScaler holds buffered tail and speaker has audio.
    let drained = false;
    const wait = audio.whenPlaybackDrained().then(() => {
      drained = true;
    });
    const queuedBeforeFlush = component.io.queuedSamples();
    component.io.play(queuedBeforeFlush);
    await Bun.sleep(30);
    expect(drained).toBe(false);

    // Wait for JITTER_DRAIN_MILLISECONDS so the buffered tail flushes to the speaker.
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 20);
    const flushedTail = component.io.queuedSamples();
    expect(flushedTail).toBeGreaterThan(0);
    expect(drained).toBe(false);

    const totalSamples = queuedBeforeFlush + flushedTail;
    const expectedSamples = (100 * 960) / 1.5;
    expect(Math.abs(totalSamples - expectedSamples) / expectedSamples).toBeLessThan(0.02);

    // Playback trace reflects what was actually queued (stretched duration, ~670 ms at midpoint).
    expect(reports).toHaveLength(1);
    expect(reports[0]?.stats.ended).toBe("drained");
    expect(reports[0]?.stats.maxQueuedMs).toBeGreaterThan(600);
    expect(reports[0]?.stats.maxQueuedMs).toBeLessThan(720);

    component.io.play(flushedTail);
    await wait;
    expect(drained).toBe(true);
    audio.close();
  });

  it("holds half-duplex echo gate closed for the full stretched 0.75x playback duration", async () => {
    const component = new FakeAudioComponent();
    const run = harness({ duplex: "half", playbackSpeed: 0.75 });
    const audio = await startConversationAudio(component, run.options);
    audio.openMicrophone();

    // 50 packets = 1.0 s of input; at 0.75x produces ~1.333 s (~64,000 samples).
    for (let sequence = 0; sequence < 50; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence, tone(48_000, 20)));
    }
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 20);
    const totalQueued = component.io.queuedSamples();
    expect(totalQueued).toBeGreaterThan(62_000);

    // Play 1.0 s (48,000 samples): at 0.75x ~0.33 s still remains, so echo gate stays closed.
    component.io.play(48_000);
    expect(audio.isPlaying()).toBe(true);
    component.io.speak(tone(48_000, 40));
    expect(run.sent).toHaveLength(0);

    // Finish the remaining stretched audio, then pass the echo tail window.
    component.io.play(component.io.queuedSamples());
    expect(audio.isPlaying()).toBe(false);
    component.io.speak(tone(48_000, 20));
    expect(run.sent).toHaveLength(0);

    run.clock.now = ECHO_TAIL_MILLISECONDS;
    component.io.speak(tone(48_000, 40));
    expect(run.sent.length).toBeGreaterThan(0);
    audio.close();
  });

  it("resets the time-scaler and resolves drain waiters immediately on dropPlayback", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(
      component,
      harness({ playbackSpeed: 1.5, playbackDrainPollMilliseconds: 10 }).options,
    );

    const pcm = new Uint8Array(new Int16Array(24_000).buffer);
    audio.receivePcm16(pcm, 24_000);
    expect(component.io.queuedSamples()).toBeGreaterThan(0);

    const wait = audio.whenPlaybackDrained();
    audio.dropPlayback();
    await wait;
    expect(component.io.queuedSamples()).toBe(0);
    expect(audio.isPlaying()).toBe(false);

    // After accepting playback again, no stale samples leak from the dropped reply.
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 20);
    expect(component.io.queuedSamples()).toBe(0);
    audio.close();
  });
});

describe("conversation audio: adaptive playout coordination", () => {
  it("keeps 180 ms PCM16 chunks in one reply and reports full telemetry and native underrun deltas", async () => {
    const component = new FakeAudioComponent({ outputRate: 24_000 });
    const reports: Array<{ stats: ReplyPlaybackStats; detail: ReplyPlaybackDetail }> = [];
    let check: () => void = () => {};
    const run = harness({
      playoutTimer: (tick) => {
        check = tick;
        return () => {
          check = () => {};
        };
      },
      reportPlayback: (stats, detail) => reports.push({ stats, detail }),
    });
    const audio = await startConversationAudio(component, run.options);
    component.io.nativeUnderruns = 2;
    component.io.targetMs = 180;
    component.io.periodSamples = 512;

    const pcm180 = new Uint8Array(24_000 * 0.18 * 2);
    audio.receivePcm16(pcm180, 24_000);
    expect(component.io.continuing).toEqual([false]);

    await Bun.sleep(200);
    run.clock.now = 200;
    component.io.play(component.io.queuedSamples());
    check();
    expect(component.io.flushes).toBe(0);
    expect(reports).toHaveLength(0);

    component.io.nativeUnderruns = 3;
    run.clock.now = 220;
    audio.receivePcm16(pcm180, 24_000);
    expect(component.io.continuing).toEqual([false, true]);

    await Bun.sleep(PCM_DRAIN_MILLISECONDS + 40);
    expect(component.io.flushes).toBe(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.stats).toMatchObject({
      ended: "drained",
      packets: 2,
      underruns: 1,
      nativeUnderruns: 1,
      targetMs: 180,
      periodSamples: 512,
      minQueuedMs: 0,
    });
    expect(reports[0]?.detail.dryPeriods.count).toBe(1);
    expect(reports[0]?.detail.payloadBytes).toMatchObject({
      count: 2,
      belowMinimum: 0,
      min: pcm180.byteLength,
      max: pcm180.byteLength,
    });
    audio.close();
  });

  it("passes localTimeScaled to io.write when playbackSpeed is active", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness({ playbackSpeed: 1.25 }).options);
    for (let sequence = 0; sequence < 10; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence, tone(48_000, 20)));
    }
    expect(component.io.localTimeScaled.length).toBeGreaterThan(0);
    expect(component.io.localTimeScaled.every(Boolean)).toBe(true);
    audio.close();
  });

  it("widens Opus reorder depth on reordering and late drops, then decays on clean replies", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);

    // Reply 1: late packet 5 after 6,7,8 triggers late drop (+2) -> depth 3 -> 5.
    for (const seq of [0, 1, 2, 3, 4, 6, 7, 8, 5]) audio.receiveOpus(opusPacket(seq));
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 40);

    // Reply 2: 3 packets behind missing packet 103 wait losslessly at depth 5, and reorder widens -> 6.
    const before = component.decodedPackets.length;
    for (const seq of [100, 101, 102, 104, 105, 106]) audio.receiveOpus(opusPacket(seq));
    expect(component.decodedPackets.slice(before)).toHaveLength(3);
    audio.receiveOpus(opusPacket(103));
    expect(component.decodedPackets.slice(before).every((packet) => packet !== null)).toBe(true);
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 40);

    // Three clean drained replies decay depth 6 -> 5 -> 4 -> 3.
    for (let clean = 0; clean < 3; clean += 1) {
      const base = 200 + clean * 100;
      for (let seq = base; seq < base + 6; seq += 1) audio.receiveOpus(opusPacket(seq));
      await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 40);
    }

    // Back at depth 3: 3 packets waiting behind missing 405 forces concealment immediately.
    const checkStart = component.decodedPackets.length;
    for (const seq of [400, 401, 402, 403, 404, 406, 407, 408]) audio.receiveOpus(opusPacket(seq));
    expect(component.decodedPackets.slice(checkStart).some((packet) => packet === null)).toBe(true);
    audio.close();
  });

  it("waits 40 ms for out-of-order packets while rebuffering before concealing a gap", async () => {
    const reply = await replyOnClock();
    reply.component.io.rebuffering = true;
    reply.arrive(0, 1, 2, 3, 4);
    reply.elapse(60);
    // Queue is 40 ms (== lowWater), play one more step so queue drops below lowWater.
    reply.arrive(6, 7);
    reply.elapse(20);
    expect(reply.component.decodedPackets).toHaveLength(5);
    // Packet 5 arrives 20 ms later -> reordered cleanly with zero concealment.
    reply.arrive(5);
    expect(reply.component.decodedPackets.every((packet) => packet !== null)).toBe(true);

    // Keep queued frozen at 80 ms (>= 40 ms lowWater) while rebuffering: concealment must still
    // fire after 40 ms without draining the speaker queue.
    const frozenQueued = reply.component.io.queuedSamples();
    expect(frozenQueued).toBe(4 * OPUS_FRAME_SAMPLES);
    reply.arrive(9, 10);
    reply.check();
    for (let step = 0; step < 30; step += 10) {
      reply.clock.now += 10;
      reply.check();
    }
    expect(reply.component.io.queuedSamples()).toBe(frozenQueued);
    expect(reply.component.decodedPackets).toHaveLength(8);
    reply.clock.now += 10;
    reply.check();
    expect(reply.component.decodedPackets.slice(8).map((p) => (p ? "packet" : "lost"))).toEqual([
      "lost",
      "packet",
      "packet",
    ]);
    expect(reply.component.fecPackets).toHaveLength(1);
    reply.audio.close();
  });

  it("drops idle Opus silence only above targetMilliseconds + 40", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, harness().options);
    component.io.targetMs = 200;
    const quiet = new Float32Array(OPUS_FRAME_SAMPLES);
    const soft = new Float32Array(OPUS_FRAME_SAMPLES).fill(0.1);
    let seq = 0;
    for (let i = 0; i < START_PACKETS; i += 1) audio.receiveOpus(opusPacket(seq++, soft));
    // Play out the loud packets and accumulate > 300 ms of played silence so playedPause is true.
    component.io.play(START_PACKETS * OPUS_FRAME_SAMPLES);
    for (let i = 0; i < 16; i += 1) {
      audio.receiveOpus(opusPacket(seq++, quiet));
      component.io.play(OPUS_FRAME_SAMPLES);
    }
    // Queue 220 ms (> 100 ms default, < 240 ms targetMs + 40): silence is still accepted.
    for (let i = 0; i < 11; i += 1) audio.receiveOpus(opusPacket(seq++, quiet));
    const at220 = component.io.queuedSamples();
    expect(at220).toBe(11 * OPUS_FRAME_SAMPLES);
    audio.receiveOpus(opusPacket(seq++, quiet));
    expect(component.io.queuedSamples()).toBe(12 * OPUS_FRAME_SAMPLES);
    audio.receiveOpus(opusPacket(seq++, quiet));
    expect(component.io.queuedSamples()).toBe(13 * OPUS_FRAME_SAMPLES);
    // Past 240 ms (13 * 20 = 260 ms > 240 ms): idle silence yields.
    audio.receiveOpus(opusPacket(seq++, quiet));
    expect(component.io.queuedSamples()).toBe(13 * OPUS_FRAME_SAMPLES);
    audio.close();
  });
});

describe("conversation audio: echo degradation and unscaled playback", () => {
  it("recomputes duplexState after openInput degrades echoCancellation and before onCaptureChange(true)", async () => {
    const component = new FakeAudioComponent({ cancellerAvailable: true });
    let duplexDuringCallback: boolean | undefined;
    const run = harness({
      onCaptureChange: (ready) => {
        if (ready) duplexDuringCallback = audio.duplex.echoCancellation;
      },
    });
    const audio = await startConversationAudio(component, run.options);
    expect(audio.duplex.echoCancellation).toBe(true);
    component.io.onOpenInput = () => {
      component.io.echoCancellation = false;
    };
    audio.openMicrophone();
    await Bun.sleep(5);
    expect(duplexDuringCallback).toBe(false);
    expect(audio.duplex).toEqual({
      requested: "full",
      microphoneDuringPlayback: false,
      echoCancellation: false,
      fellBackToHalf: true,
    });
    await audio.close();
  });

  it("leaves playback samples and level unchanged regardless of loud or quiet microphone input", async () => {
    const component = new FakeAudioComponent({ cancellerAvailable: true });
    const audio = await startConversationAudio(component, harness().options);
    audio.openMicrophone();

    const quiet = new Float32Array(OPUS_FRAME_SAMPLES).fill(0.001);
    const loud = new Float32Array(OPUS_FRAME_SAMPLES).fill(0.9);
    const baseline = tone(48_000, 20);
    for (let sequence = 0; sequence < START_PACKETS; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence, baseline));
    }
    const quietOut = component.io.drain();
    for (let i = 0; i < 20; i += 1) component.io.speak(quiet);
    for (let sequence = START_PACKETS; sequence < START_PACKETS * 2; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence, baseline));
    }
    const afterQuiet = component.io.drain();
    for (let i = 0; i < 20; i += 1) component.io.speak(loud);
    for (let sequence = START_PACKETS * 2; sequence < START_PACKETS * 3; sequence += 1) {
      audio.receiveOpus(opusPacket(sequence, baseline));
    }
    const afterLoud = component.io.drain();

    expect(Buffer.from(afterQuiet.buffer).equals(Buffer.from(quietOut.buffer))).toBe(true);
    expect(Buffer.from(afterLoud.buffer).equals(Buffer.from(quietOut.buffer))).toBe(true);
    component.io.write(baseline);
    const played = component.io.play(OPUS_FRAME_SAMPLES);
    expect(Buffer.from(played.buffer).equals(Buffer.from(baseline.buffer))).toBe(true);
    await audio.close();
  });
});
