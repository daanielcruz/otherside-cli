import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { AudioProcess } from "@/engine/voice/audio-process/supervisor.ts";
import { audioComponentOf, codecFrom } from "@/engine/voice/conversation/component.ts";
import { OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import { builtOpusCodec } from "./audio-component-fixture.ts";

const FAKE_PROCESS = join(
  import.meta.dir,
  "..",
  "..",
  "audio-process",
  "__tests__",
  "fake-audio-process.ts",
);

function codecAddon(): Record<string, unknown> {
  return {
    OpusEncoder: class {
      encode(frame: Buffer): Buffer {
        return Buffer.from([frame.byteLength / 4 / 8]);
      }
    },
    OpusDecoder: class {
      decode(packet: Buffer | null): Buffer {
        return Buffer.from(Float32Array.of(packet ? 1 : 0).buffer);
      }
    },
  };
}

function fakeProcess(): AudioProcess {
  return new AudioProcess(async () =>
    spawnOwnedProcess(
      [process.execPath, FAKE_PROCESS, "answers"],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      { kind: "service" },
    ),
  );
}

describe("conversation audio component", () => {
  it("refuses an addon without the Opus codec", () => {
    expect(codecFrom(null)).toBeNull();
    const { OpusDecoder: _missing, ...partial } = codecAddon();
    expect(codecFrom(partial)).toBeNull();
    expect(audioComponentOf(fakeProcess(), partial)).toBeNull();
  });

  it("encodes and decodes in-process, through the addon", () => {
    const codec = codecFrom(codecAddon());
    if (!codec) throw new Error("expected a codec");
    expect([...codec.createOpusEncoder().encode(new Float32Array(960))]).toEqual([120]);
    const decoder = codec.createOpusDecoder();
    expect([...decoder.decode(Uint8Array.of(1))]).toEqual([1]);
    expect([...decoder.decode(null)]).toEqual([0]);
  });

  it("lists and opens devices in the audio process", async () => {
    const audio = fakeProcess();
    try {
      const component = audioComponentOf(audio, codecAddon());
      if (!component) throw new Error("expected a component");
      expect(await component.listDevices()).toEqual({
        inputs: [{ id: "fake:mic", name: "Fake Microphone", isDefault: true }],
        outputs: [{ id: "fake:speaker", name: "Fake Speaker", isDefault: true }],
      });
      const io = await component.openVoiceIo(
        { input: "fake:mic", echoCancellation: true, queueLimitMilliseconds: 1_000 },
        { onInput: () => {}, onDeviceFallback: () => {}, onError: () => {}, onLost: () => {} },
      );
      expect(io).toMatchObject({ inputRate: 48_000, outputRate: 48_000, echoCancellation: true });
      await io.stop();
    } finally {
      audio.stop();
    }
  });
});

const built = builtOpusCodec();

describe.skipIf(!built)("conversation audio component: the built addon", () => {
  it("encodes a 20 ms frame into one packet and decodes or conceals 960 samples", () => {
    if (!built) throw new Error("the addon is not built");
    const frame = Float32Array.from(
      { length: 960 },
      (_, index) => 0.5 * Math.sin((2 * Math.PI * 440 * index) / 48_000),
    );
    const encoder = built.createOpusEncoder();
    const decoder = built.createOpusDecoder();
    for (let count = 0; count < 5; count += 1) {
      const packet = encoder.encode(frame);
      expect(packet.byteLength).toBeGreaterThan(0);
      expect(decoder.decode(packet)).toHaveLength(960);
    }
    const concealed = decoder.decode(null);
    expect(concealed).toHaveLength(960);
    let peak = 0;
    let sum = 0;
    for (const sample of concealed) {
      peak = Math.max(peak, Math.abs(sample));
      sum += sample;
    }
    expect(peak).toBeLessThan(0.85);
    expect(Math.abs(sum / concealed.length)).toBeLessThan(0.05);
    const nextPacket = encoder.encode(frame);
    const recovered = decoder.decodeFec?.(nextPacket);
    expect(recovered?.length).toBe(OPUS_FRAME_SAMPLES);
    expect(() => encoder.encode(new Float32Array(480))).toThrow("960 samples");
  });
});
