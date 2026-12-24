import { OPUS_SAMPLE_RATE } from "./format.ts";
import { Resampler } from "./resample.ts";
import { TimeScaler } from "./time-scale.ts";

const NO_SAMPLES = new Float32Array(0);

/**
 * What incoming audio passes through on its way to the speaker: conversion to the rate the
 * chain was built at, then the local time-scaling when a speed is set. A chain is replaced only
 * between replies, so a reply never meets a fresh resampler or time-scaler mid-word. When the
 * speaker moves mid-reply to a device at another rate, a bridge carries the rest of the reply
 * to the new rate, continuing the audio the move carried over without a seam.
 */
export class PlaybackChain {
  private readonly opus: Resampler;
  private pcm: Resampler | null = null;
  private readonly timeScaler: TimeScaler | null;
  private bridge: Resampler | null = null;

  /** `speed` undefined plays at the pace the audio arrives; 1 still runs the time-scaler. */
  constructor(
    readonly rate: number,
    readonly speed: number | undefined,
  ) {
    this.opus = new Resampler(OPUS_SAMPLE_RATE, rate);
    this.timeScaler = speed === undefined ? null : new TimeScaler(rate, speed);
  }

  /** The rate of what comes out: the speaker's. */
  outputRate(): number {
    return this.bridge?.targetRate ?? this.rate;
  }

  scalesTime(): boolean {
    return this.timeScaler !== null;
  }

  fromOpus(decoded: Float32Array): Float32Array {
    return this.stretchAndBridge(this.opus.push(decoded));
  }

  fromPcm(samples: Float32Array, sampleRate: number): Float32Array {
    if (this.pcm?.sourceRate !== sampleRate) this.pcm = new Resampler(sampleRate, this.rate);
    return this.stretchAndBridge(this.pcm.push(samples));
  }

  /** What the time-scaler still holds, at the end of a reply. */
  flush(): Float32Array {
    if (this.timeScaler === null) return NO_SAMPLES;
    return this.bridged(this.timeScaler.flush());
  }

  /** Playback was dropped: nothing held is played. */
  reset(): void {
    this.opus.reset();
    this.pcm = null;
    this.timeScaler?.reset();
    this.bridge?.reset();
  }

  /** Samples held back by the time-scaler, not yet given to the speaker. */
  bufferedSamples(): number {
    return this.timeScaler?.bufferedSamples() ?? 0;
  }

  /**
   * The speaker moved from a device at `from` Hz to one at `to` Hz. `unplayed`, at `from`, is
   * returned at `to`, and what the chain gives next follows it at `to`.
   */
  carryOver(unplayed: Float32Array, rates: { from: number; to: number }): Float32Array {
    const { from, to } = rates;
    if (from === to) return unplayed;
    const converter = new Resampler(from, to);
    const carried = converter.push(unplayed);
    if (this.rate === to) this.bridge = null;
    else if (this.rate === from) this.bridge = converter;
    else this.bridge = new Resampler(this.rate, to);
    return carried;
  }

  private stretchAndBridge(samples: Float32Array): Float32Array {
    const stretched = this.timeScaler === null ? samples : this.timeScaler.push(samples);
    return this.bridged(stretched);
  }

  private bridged(samples: Float32Array): Float32Array {
    if (this.bridge === null || samples.length === 0) return samples;
    return this.bridge.push(samples);
  }
}
