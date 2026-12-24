import { describe, expect, it } from "bun:test";
import { FrameAssembler } from "@/engine/voice/conversation/frames.ts";
import { Resampler } from "@/engine/voice/conversation/resample.ts";
import { tone } from "./audio-component-fixture.ts";

/** Stated bound: a round trip through any supported pair stays 60 dB below the signal. */
const ROUND_TRIP_ERROR_DB = -60;

function inChunks(resampler: Resampler, input: Float32Array, size: number): Float32Array {
  const output: number[] = [];
  for (let offset = 0; offset < input.length; offset += size) {
    output.push(...resampler.push(input.subarray(offset, offset + size)));
  }
  return Float32Array.from(output);
}

function errorDecibels(original: Float32Array, returned: Float32Array, edge: number): number {
  let error = 0;
  let signal = 0;
  for (let index = edge; index < returned.length - edge; index += 1) {
    error += ((returned[index] ?? 0) - (original[index] ?? 0)) ** 2;
    signal += (original[index] ?? 0) ** 2;
  }
  return 10 * Math.log10(error / signal);
}

describe("conversation resampling", () => {
  const pairs: Array<[number, number]> = [
    [48_000, 16_000],
    [48_000, 24_000],
    [44_100, 48_000],
    [44_100, 16_000],
    [16_000, 48_000],
    [24_000, 44_100],
  ];

  for (const [source, target] of pairs) {
    it(`round trips ${source} Hz through ${target} Hz within ${ROUND_TRIP_ERROR_DB} dB`, () => {
      for (const frequency of [440, 1_000, 3_000]) {
        const original = tone(source, 500, frequency);
        const there = inChunks(new Resampler(source, target), original, 441);
        const back = inChunks(new Resampler(target, source), there, 333);
        expect(Math.abs(there.length - (original.length * target) / source)).toBeLessThan(64);
        expect(errorDecibels(original, back, source / 100)).toBeLessThan(ROUND_TRIP_ERROR_DB);
      }
    });
  }

  it("removes content above the target's band instead of folding it down", () => {
    const high = tone(48_000, 200, 12_000);
    const output = new Resampler(48_000, 16_000).push(high);
    const middle = output.subarray(100, output.length - 100);
    const peak = middle.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
    expect(peak).toBeLessThan(0.005);
  });

  it("gives the same stream whatever the chunking", () => {
    const input = tone(44_100, 100);
    const whole = new Resampler(44_100, 16_000).push(input);
    const chunked = inChunks(new Resampler(44_100, 16_000), input, 7);
    expect(chunked).toEqual(whole);
  });

  it("passes equal rates through unchanged and silences non-finite samples", () => {
    const output = new Resampler(48_000, 48_000).push(Float32Array.from([0.25, Number.NaN, -1]));
    expect([...output]).toEqual([0.25, 0, -1]);
  });

  it("starts afresh after a reset", () => {
    const resampler = new Resampler(48_000, 16_000);
    const first = resampler.push(tone(48_000, 50));
    resampler.reset();
    expect(resampler.push(tone(48_000, 50))).toEqual(first);
  });
});

describe("conversation framing", () => {
  it("cuts any chunking into frames of exactly the frame size, in order", () => {
    const framer = new FrameAssembler(960);
    const input = Float32Array.from({ length: 5_000 }, (_, index) => index);
    const frames: Float32Array[] = [];
    let offset = 0;
    for (const size of [1, 959, 2, 1_500, 538]) {
      frames.push(...framer.push(input.subarray(offset, offset + size)));
      offset += size;
    }
    expect(frames.map((frame) => frame.length)).toEqual([960, 960, 960]);
    expect(frames.flatMap((frame) => [...frame])).toEqual([...input.subarray(0, 2_880)]);
  });

  it("forgets a partial frame when cleared", () => {
    const framer = new FrameAssembler(4);
    framer.push(Float32Array.from([1, 2, 3]));
    framer.clear();
    expect(framer.push(Float32Array.from([5, 6, 7, 8]))).toEqual([Float32Array.from([5, 6, 7, 8])]);
  });
});
