import { describe, expect, it } from "bun:test";
import {
  type ConversationAudio,
  type ConversationAudioOptions,
  type DeviceFallbackCause,
  JITTER_DRAIN_MILLISECONDS,
  startConversationAudio,
} from "@/engine/voice/conversation/audio.ts";
import { OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import { Resampler } from "@/engine/voice/conversation/resample.ts";
import { MOVED_FADE_IN_MILLISECONDS } from "@/engine/voice/conversation/speaker-move.ts";
import type { AudioDevice, AudioDirection } from "@/kernel/std/types/audio-device.ts";
import { FakeAudioComponent, type FakeVoiceIo, tone } from "./audio-component-fixture.ts";

interface Run {
  sent: Uint8Array[];
  errors: string[];
  fallbacks: Array<{ direction: AudioDirection; device: AudioDevice; cause: DeviceFallbackCause }>;
  options: ConversationAudioOptions;
}

function run(overrides: Partial<ConversationAudioOptions> = {}): Run {
  const sent: Uint8Array[] = [];
  const errors: string[] = [];
  const fallbacks: Run["fallbacks"] = [];
  return {
    sent,
    errors,
    fallbacks,
    options: {
      outgoing: { encoding: "opus" },
      send: (frame) => sent.push(frame),
      onDeviceFallback: (direction, device, cause) => fallbacks.push({ direction, device, cause }),
      onError: (message) => errors.push(message),
      onLost: (message) => errors.push(`lost: ${message}`),
      playoutTimer: () => () => {},
      ...overrides,
    },
  };
}

/** A reply's audio: a slow ramp, so every sample is told apart from its neighbours. */
function speech(packets: number): Float32Array {
  const length = packets * OPUS_FRAME_SAMPLES;
  return Float32Array.from({ length }, (_, index) => 0.1 + (0.8 * index) / length);
}

function packetOf(
  audio: Float32Array,
  sequence: number,
): { sequence: number; payload: Uint8Array } {
  const frame = audio.slice(sequence * OPUS_FRAME_SAMPLES, (sequence + 1) * OPUS_FRAME_SAMPLES);
  return { sequence, payload: new Uint8Array(frame.buffer) };
}

function receive(
  audio: ConversationAudio,
  reply: Float32Array,
  sequences: readonly number[],
): void {
  for (const sequence of sequences) audio.receiveOpus(packetOf(reply, sequence));
}

function range(from: number, to: number): number[] {
  return Array.from({ length: to - from }, (_, index) => from + index);
}

function fadeLength(rate: number): number {
  return Math.round((rate * MOVED_FADE_IN_MILLISECONDS) / 1000);
}

function expectSameAfterFade(played: Float32Array, expected: Float32Array, rate: number): void {
  const fade = fadeLength(rate);
  expect(played.length).toBe(expected.length);
  expect(Math.abs(played[0] ?? 1)).toBeLessThan(0.01);
  for (let index = 0; index < fade; index += 1) {
    expect(Math.abs(played[index] ?? 0)).toBeLessThanOrEqual(Math.abs(expected[index] ?? 0) + 1e-6);
  }
  const rest = Array.from(played.subarray(fade));
  const expectedRest = Array.from(expected.subarray(fade));
  expect(rest.every((sample, index) => Math.abs(sample - (expectedRest[index] ?? 0)) < 1e-6)).toBe(
    true,
  );
}

describe("conversation audio: moving the speaker mid-reply", () => {
  it("plays what the old speaker had not played on the new one, none of it twice, rising from silence", async () => {
    const component = new FakeAudioComponent();
    const calls = run();
    const audio = await startConversationAudio(component, calls.options);
    const reply = speech(30);
    receive(audio, reply, range(0, 20));
    const old = component.io;
    old.play(7_000);
    const unplayed = reply.slice(7_000, 20 * OPUS_FRAME_SAMPLES);

    await audio.switchDevices({ output: "output-headset" });

    const moved = component.io;
    expect(moved).not.toBe(old);
    expect(moved.request.output).toBe("output-headset");
    expect(old.stopped).toBe(true);
    expect(old.clears).toBe(1);
    expectSameAfterFade(moved.drain(), unplayed, 48_000);
    audio.close();
  });

  it("keeps the packets held in the jitter buffer and plays the rest of the reply on the new speaker", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    const reply = speech(30);
    receive(audio, reply, [...range(0, 10), 11, 12]);
    component.io.play(10 * OPUS_FRAME_SAMPLES);

    await audio.switchDevices({ output: "output-headset" });
    receive(audio, reply, [10, ...range(13, 30)]);

    expectSameAfterFade(component.io.drain(), reply.subarray(10 * OPUS_FRAME_SAMPLES), 48_000);
    expect(component.decodedPackets.every((packet) => packet !== null)).toBe(true);
    audio.close();
  });

  it("goes on at a new speaker's rate with the rest of the reply continuing without a seam", async () => {
    const component = new FakeAudioComponent({ deviceRates: { "output-headset": 44_100 } });
    const audio = await startConversationAudio(component, run().options);
    const reply = speech(40);
    receive(audio, reply, range(0, 20));
    component.io.play(5_000);

    await audio.switchDevices({ output: "output-headset" });
    receive(audio, reply, range(20, 40));

    expect(component.io.outputRate).toBe(44_100);
    const continuous = new Resampler(48_000, 44_100).push(reply.subarray(5_000));
    expectSameAfterFade(component.io.drain(), continuous, 44_100);
    audio.close();
  });

  it("plays audio that arrives while the devices move once the new speaker opens", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    const reply = speech(20);
    receive(audio, reply, range(0, 10));

    const moving = audio.switchDevices({ output: "output-headset" });
    receive(audio, reply, range(10, 20));
    let drained = false;
    void audio.whenPlaybackDrained().then(() => {
      drained = true;
    });
    await moving;

    expectSameAfterFade(component.io.drain(), reply, 48_000);
    expect(drained).toBe(false);
    audio.close();
  });

  it("starts nothing on the new speaker when nothing was playing", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    await audio.switchDevices({ output: "output-headset" });
    expect(component.io.queuedSamples()).toBe(0);
    const reply = speech(5);
    receive(audio, reply, range(0, 5));
    expect(Array.from(component.io.drain())).toEqual(Array.from(reply));
    audio.close();
  });

  it("drops what was carried when playback is dropped during the move", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    receive(audio, speech(10), range(0, 10));
    const moving = audio.switchDevices({ output: "output-headset" });
    audio.dropPlayback();
    await moving;
    expect(component.io.queuedSamples()).toBe(0);
    audio.close();
  });
});

describe("conversation audio: moving the microphone", () => {
  it("keeps sending frames from the new microphone and releases the old one", async () => {
    const component = new FakeAudioComponent();
    const calls = run();
    const audio = await startConversationAudio(component, calls.options);
    audio.openMicrophone();
    const old = component.io;
    old.speak(tone(48_000, 100));
    expect(calls.sent).toHaveLength(5);

    await audio.switchDevices({ input: "input-headset" });

    const moved = component.io;
    expect(moved.request.input).toBe("input-headset");
    expect(old.inputOpen).toBe(false);
    expect(old.stopped).toBe(true);
    expect(moved.inputOpen).toBe(true);
    moved.speak(tone(48_000, 100));
    expect(calls.sent).toHaveLength(10);
    audio.close();
  });

  it("resamples a new microphone at another rate into the same frames", async () => {
    const component = new FakeAudioComponent({ deviceRates: { "input-headset": 16_000 } });
    const calls = run();
    const audio = await startConversationAudio(component, calls.options);
    audio.openMicrophone();
    await audio.switchDevices({ input: "input-headset" });
    component.io.speak(tone(16_000, 200));
    expect(new Set(component.encodedFrameSizes)).toEqual(new Set([OPUS_FRAME_SAMPLES]));
    expect(calls.sent.length).toBeGreaterThanOrEqual(9);
    audio.close();
  });

  it("leaves a muted microphone closed on the new device", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    await audio.switchDevices({ input: "input-headset" });
    expect(component.io.inputOpen).toBe(false);
    audio.close();
  });

  it("asks the new devices for the same echo cancellation", async () => {
    const component = new FakeAudioComponent({ cancellerAvailable: true });
    const audio = await startConversationAudio(component, run({ duplex: "full" }).options);
    await audio.switchDevices({ input: "input-headset", output: "output-headset" });
    expect(component.io.request.echoCancellation).toBe(true);
    expect(audio.duplex.microphoneDuringPlayback).toBe(true);
    audio.close();
  });
});

describe("conversation audio: a device that will not open", () => {
  it("stays on the devices in use, says so, and keeps the reply playing", async () => {
    const component = new FakeAudioComponent({ refusedDevices: ["output-headset"] });
    const calls = run();
    const audio = await startConversationAudio(component, calls.options);
    audio.openMicrophone();
    const reply = speech(10);
    receive(audio, reply, range(0, 10));

    await audio.switchDevices({ output: "output-headset" });

    const stayed: FakeVoiceIo = component.io;
    expect(stayed.request.output).toBeUndefined();
    expect(stayed.inputOpen).toBe(true);
    expect(calls.fallbacks).toEqual([
      {
        direction: "output",
        device: { id: "output-default", name: "Built-in Speakers", isDefault: true },
        cause: "refused",
      },
    ]);
    expectSameAfterFade(stayed.drain(), reply, 48_000);
    stayed.speak(tone(48_000, 40));
    expect(calls.sent).toHaveLength(2);
    audio.close();
  });

  it("does not try a refused device again until it is asked for again", async () => {
    const component = new FakeAudioComponent({ refusedDevices: ["output-headset"] });
    const audio = await startConversationAudio(component, run().options);
    await audio.switchDevices({ output: "output-headset" });
    const opened = component.opened.length;
    await audio.switchDevices({});
    expect(component.opened).toHaveLength(opened);
    audio.close();
  });
});

describe("conversation audio: which moves are made", () => {
  it("does not reopen devices already in use", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(
      component,
      run({ devices: { output: "output-headset" } }).options,
    );
    await audio.switchDevices({ output: "output-headset" });
    expect(component.opened).toHaveLength(1);
    audio.close();
  });

  it("ends on the last devices asked for when asked again during a move", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    const first = audio.switchDevices({ output: "output-headset" });
    const second = audio.switchDevices({ input: "input-headset", output: "output-headset" });
    await Promise.all([first, second]);
    expect(component.io.request).toMatchObject({
      input: "input-headset",
      output: "output-headset",
    });
    expect(component.opened.filter((io) => !io.stopped)).toHaveLength(1);
    audio.close();
  });

  it("opens nothing once the audio is closed", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    receive(audio, speech(10), range(0, 10));
    const moving = audio.switchDevices({ output: "output-headset" });
    audio.close();
    await moving;
    expect(component.opened).toHaveLength(1);
    expect(component.io.stopped).toBe(true);
  });
});

describe("conversation audio: changing the local speed", () => {
  it("keeps the speed a reply started at until the reply ends", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    const reply = speech(100);
    receive(audio, reply, range(0, 50));
    audio.setPlaybackSpeed(1.5);
    receive(audio, reply, range(50, 100));
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 30);
    expect(Array.from(component.io.drain())).toEqual(Array.from(reply));

    receive(audio, speech(60), range(0, 60));
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 30);
    const expected = (60 * OPUS_FRAME_SAMPLES) / 1.5;
    expect(Math.abs(component.io.drain().length - expected) / expected).toBeLessThan(0.05);
    audio.close();
  });

  it("applies a speed at once between replies", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run({ playbackSpeed: 1.5 }).options);
    audio.setPlaybackSpeed(undefined);
    const reply = speech(10);
    receive(audio, reply, range(0, 10));
    expect(Array.from(component.io.drain())).toEqual(Array.from(reply));
    audio.close();
  });

  it("changes the speed after a dropped reply", async () => {
    const component = new FakeAudioComponent();
    const audio = await startConversationAudio(component, run().options);
    receive(audio, speech(10), range(0, 10));
    audio.setPlaybackSpeed(1.5);
    audio.dropPlayback();
    audio.acceptPlayback();
    receive(audio, speech(60), range(0, 60));
    await Bun.sleep(JITTER_DRAIN_MILLISECONDS + 30);
    const expected = (60 * OPUS_FRAME_SAMPLES) / 1.5;
    expect(Math.abs(component.io.drain().length - expected) / expected).toBeLessThan(0.05);
    audio.close();
  });
});
