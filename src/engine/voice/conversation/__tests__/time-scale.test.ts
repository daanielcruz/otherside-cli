import { describe, expect, it } from "bun:test";
import { TimeScaler } from "@/engine/voice/conversation/time-scale.ts";
import { VOICE_SPEEDS } from "@/kernel/std/types/voice-speed.ts";

const SAMPLE_RATE = 48_000;
const OPUS_CHUNK_SAMPLES = 960;

function sineWave(sampleRate: number, seconds: number, frequencyHz: number): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const out = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = 0.6 * Math.sin((2 * Math.PI * frequencyHz * index) / sampleRate);
  }
  return out;
}

/** Voiced speech-like harmonic stack with slow syllabic amplitude modulation. */
function harmonicSpeechSignal(
  sampleRate: number,
  seconds: number,
  fundamentalHz: number,
): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const out = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const time = index / sampleRate;
    const envelope = 0.65 + 0.35 * Math.sin(2 * Math.PI * 3.5 * time);
    const wave =
      0.5 * Math.sin(2 * Math.PI * fundamentalHz * time) +
      0.3 * Math.sin(2 * Math.PI * fundamentalHz * 2 * time + 0.4) +
      0.15 * Math.sin(2 * Math.PI * fundamentalHz * 3 * time + 1.1) +
      0.08 * Math.sin(2 * Math.PI * fundamentalHz * 4 * time + 0.7);
    out[index] = 0.65 * envelope * wave;
  }
  return out;
}

function maxSampleStep(samples: Float32Array): number {
  let largest = 0;
  for (let index = 1; index < samples.length; index += 1) {
    const step = Math.abs((samples[index] ?? 0) - (samples[index - 1] ?? 0));
    if (step > largest) largest = step;
  }
  return largest;
}

/**
 * Finds the dominant frequency in [minHz, maxHz] via Hann-windowed Goertzel/DFT search,
 * refined to 0.1 Hz around the coarse peak.
 */
function dominantFrequency(
  samples: Float32Array,
  sampleRate: number,
  minHz: number,
  maxHz: number,
): number {
  const start = Math.floor(samples.length * 0.1);
  const end = Math.min(
    samples.length,
    start + Math.min(sampleRate, Math.floor(samples.length * 0.8)),
  );
  const count = end - start;
  const windowed = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * index) / (count - 1)));
    windowed[index] = (samples[start + index] ?? 0) * w;
  }

  const magnitude = (freqHz: number): number => {
    const omega = (2 * Math.PI * freqHz) / sampleRate;
    const cos = Math.cos(omega);
    const sin = Math.sin(omega);
    let real = 0;
    let imag = 0;
    let c = 1;
    let s = 0;
    for (let index = 0; index < count; index += 1) {
      const sample = windowed[index] ?? 0;
      real += sample * c;
      imag += sample * s;
      const nextC = c * cos - s * sin;
      s = s * cos + c * sin;
      c = nextC;
    }
    return real * real + imag * imag;
  };

  let bestFreq = minHz;
  let bestPower = -1;
  for (let freq = minHz; freq <= maxHz; freq += 2) {
    const power = magnitude(freq);
    if (power > bestPower) {
      bestPower = power;
      bestFreq = freq;
    }
  }
  let refinedFreq = bestFreq;
  let refinedPower = bestPower;
  for (
    let freq = Math.max(minHz, bestFreq - 2);
    freq <= Math.min(maxHz, bestFreq + 2);
    freq += 0.1
  ) {
    const power = magnitude(freq);
    if (power > refinedPower) {
      refinedPower = power;
      refinedFreq = freq;
    }
  }
  return refinedFreq;
}

function concat(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function streamThrough(
  scaler: TimeScaler,
  input: Float32Array,
  chunkSizes: readonly number[],
): Float32Array {
  const chunks: Float32Array[] = [];
  let offset = 0;
  let step = 0;
  while (offset < input.length) {
    const size = chunkSizes[step % chunkSizes.length] ?? OPUS_CHUNK_SAMPLES;
    const slice = input.subarray(offset, Math.min(input.length, offset + size));
    const produced = scaler.push(slice);
    if (produced.length > 0) chunks.push(produced);
    offset += slice.length;
    step += 1;
  }
  const tail = scaler.flush();
  if (tail.length > 0) chunks.push(tail);
  return concat(chunks);
}

describe("TimeScaler", () => {
  it("bypasses completely at 1x with bit-identical samples and zero buffered state", () => {
    const scaler = new TimeScaler(SAMPLE_RATE, 1);
    expect(scaler.passthrough).toBe(true);
    expect(scaler.latencyMilliseconds()).toBe(0);

    const input = harmonicSpeechSignal(SAMPLE_RATE, 0.2, 165);
    const out = scaler.push(input);
    expect(out).toBe(input);
    expect(Buffer.from(out.buffer, out.byteOffset, out.byteLength)).toEqual(
      Buffer.from(input.buffer, input.byteOffset, input.byteLength),
    );
    expect(scaler.bufferedSamples()).toBe(0);
    expect(scaler.flush().length).toBe(0);
  });

  it("keeps algorithmic latency bounded to a few tens of milliseconds", () => {
    const scaler = new TimeScaler(SAMPLE_RATE, 1.5);
    expect(scaler.latencyMilliseconds()).toBeGreaterThan(0);
    expect(scaler.latencyMilliseconds()).toBeLessThanOrEqual(40);
  });

  for (const speed of VOICE_SPEEDS.filter((value) => value !== 1)) {
    it(`preserves pitch within 1%, length within 2%, and step smoothness for a sine at ${speed}x`, () => {
      const input = sineWave(SAMPLE_RATE, 3, 220);
      const scaler = new TimeScaler(SAMPLE_RATE, speed);
      const output = streamThrough(scaler, input, [OPUS_CHUNK_SAMPLES]);

      const expectedLength = input.length / speed;
      const lengthError = Math.abs(output.length - expectedLength) / expectedLength;
      expect(lengthError).toBeLessThan(0.02);

      const inputStep = maxSampleStep(input);
      const outputStep = maxSampleStep(output);
      expect(outputStep).toBeLessThanOrEqual(inputStep * 1.01);

      const inputFreq = dominantFrequency(input, SAMPLE_RATE, 180, 260);
      const outputFreq = dominantFrequency(output, SAMPLE_RATE, 180, 260);
      expect(Math.abs(outputFreq - inputFreq) / inputFreq).toBeLessThan(0.01);
    });

    it(`preserves pitch within 1%, length within 2%, and step smoothness for harmonic speech at ${speed}x`, () => {
      const input = harmonicSpeechSignal(SAMPLE_RATE, 3, 145);
      const scaler = new TimeScaler(SAMPLE_RATE, speed);
      const output = streamThrough(scaler, input, [OPUS_CHUNK_SAMPLES]);

      const expectedLength = input.length / speed;
      const lengthError = Math.abs(output.length - expectedLength) / expectedLength;
      expect(lengthError).toBeLessThan(0.02);

      const inputStep = maxSampleStep(input);
      const outputStep = maxSampleStep(output);
      expect(outputStep).toBeLessThanOrEqual(inputStep * 1.01);

      const inputFreq = dominantFrequency(input, SAMPLE_RATE, 110, 190);
      const outputFreq = dominantFrequency(output, SAMPLE_RATE, 110, 190);
      expect(Math.abs(outputFreq - inputFreq) / inputFreq).toBeLessThan(0.01);
    });
  }

  it("handles irregular PCM chunk boundaries and flushes short tails without loss", () => {
    const input = harmonicSpeechSignal(SAMPLE_RATE, 2.5, 160);
    const scaler = new TimeScaler(SAMPLE_RATE, 1.5);
    const output = streamThrough(scaler, input, [137, 513, 1024, 67, 1777]);

    const expectedLength = input.length / 1.5;
    expect(Math.abs(output.length - expectedLength) / expectedLength).toBeLessThan(0.02);
    expect(scaler.bufferedSamples()).toBe(0);

    const shortClip = sineWave(SAMPLE_RATE, 0.015, 300);
    expect(scaler.push(shortClip).length).toBe(0);
    expect(scaler.bufferedSamples()).toBe(shortClip.length);
    const flushed = scaler.flush();
    expect(flushed).toEqual(shortClip);
    expect(scaler.bufferedSamples()).toBe(0);
  });

  it("resets buffered state cleanly when playback is dropped", () => {
    const scaler = new TimeScaler(SAMPLE_RATE, 1.5);
    const first = sineWave(SAMPLE_RATE, 0.2, 440);
    scaler.push(first);
    expect(scaler.bufferedSamples()).toBeGreaterThan(0);

    scaler.reset();
    expect(scaler.bufferedSamples()).toBe(0);
    expect(scaler.flush().length).toBe(0);

    const second = sineWave(SAMPLE_RATE, 2, 260);
    const output = streamThrough(scaler, second, [OPUS_CHUNK_SAMPLES]);
    const freq = dominantFrequency(output, SAMPLE_RATE, 200, 320);
    expect(Math.abs(freq - 260) / 260).toBeLessThan(0.01);
  });

  it("runs well under real time at 48 kHz mono", () => {
    const seconds = 5;
    const input = harmonicSpeechSignal(SAMPLE_RATE, seconds, 150);
    const scaler = new TimeScaler(SAMPLE_RATE, 1.5);
    // Warm up JIT once before measuring.
    streamThrough(scaler, input.subarray(0, SAMPLE_RATE), [OPUS_CHUNK_SAMPLES]);

    const start = performance.now();
    const output = streamThrough(scaler, input, [OPUS_CHUNK_SAMPLES]);
    const elapsedMs = performance.now() - start;
    const msPerAudioSecond = elapsedMs / seconds;

    expect(output.length).toBeGreaterThan(0);
    expect(msPerAudioSecond).toBeLessThan(100);
  });
});
