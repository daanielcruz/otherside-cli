const ZERO_CROSSINGS = 10;
const CUTOFF = 0.9;
const MAX_PHASES = 1024;

function greatestCommonDivisor(left: number, right: number): number {
  return right === 0 ? left : greatestCommonDivisor(right, left % right);
}

function sinc(x: number): number {
  return x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
}

function blackman(position: number): number {
  return 0.42 + 0.5 * Math.cos(Math.PI * position) + 0.08 * Math.cos(2 * Math.PI * position);
}

/**
 * Streaming band-limited resampler for float mono audio. Output sample n sits exactly at input
 * time n * source / target, so a round trip keeps its alignment; each output waits for
 * `halfWidth` input samples of lookahead.
 */
export class Resampler {
  private readonly passthrough: boolean;
  private readonly step: number;
  private readonly phases: number;
  private readonly halfWidth: number;
  private readonly kernels: Float32Array[];
  private history: Float32Array;
  private index: number;
  private phase = 0;

  constructor(
    readonly sourceRate: number,
    readonly targetRate: number,
  ) {
    if (!Number.isInteger(sourceRate) || !Number.isInteger(targetRate)) {
      throw new Error("audio sample rates must be whole numbers");
    }
    if (sourceRate <= 0 || targetRate <= 0) throw new Error("audio sample rates must be positive");
    this.passthrough = sourceRate === targetRate;
    const divisor = greatestCommonDivisor(sourceRate, targetRate);
    this.step = sourceRate / divisor;
    this.phases = targetRate / divisor;
    const cutoff = CUTOFF * Math.min(1, targetRate / sourceRate);
    this.halfWidth = Math.ceil(ZERO_CROSSINGS / cutoff);
    const tableSize = Math.min(this.phases, MAX_PHASES);
    this.kernels = Array.from({ length: tableSize }, (_, table) =>
      this.kernel(table / tableSize, cutoff),
    );
    this.history = new Float32Array(this.halfWidth);
    this.index = this.halfWidth;
  }

  push(input: Float32Array): Float32Array {
    if (this.passthrough) return Float32Array.from(input, finiteSample);
    const history = new Float32Array(this.history.length + input.length);
    history.set(this.history);
    for (let offset = 0; offset < input.length; offset += 1) {
      history[this.history.length + offset] = finiteSample(input[offset] ?? 0);
    }
    const capacity = Math.ceil(((history.length - this.index) * this.phases) / this.step) + 1;
    const output = new Float32Array(Math.max(capacity, 0));
    let produced = 0;
    while (this.index + this.halfWidth < history.length) {
      const kernel = this.kernels[Math.floor((this.phase * this.kernels.length) / this.phases)];
      if (!kernel) break;
      const first = this.index - this.halfWidth + 1;
      let sum = 0;
      for (let tap = 0; tap < kernel.length; tap += 1) {
        sum += (history[first + tap] ?? 0) * (kernel[tap] ?? 0);
      }
      output[produced] = sum;
      produced += 1;
      this.phase += this.step;
      this.index += Math.floor(this.phase / this.phases);
      this.phase %= this.phases;
    }
    const consumed = Math.max(0, Math.min(this.index - this.halfWidth + 1, history.length));
    this.history = history.slice(consumed);
    this.index -= consumed;
    return output.slice(0, produced);
  }

  reset(): void {
    this.history = new Float32Array(this.halfWidth);
    this.index = this.halfWidth;
    this.phase = 0;
  }

  private kernel(fraction: number, cutoff: number): Float32Array {
    const taps = new Float32Array(this.halfWidth * 2);
    let total = 0;
    for (let tap = 0; tap < taps.length; tap += 1) {
      const distance = fraction + this.halfWidth - 1 - tap;
      const weight = cutoff * sinc(cutoff * distance) * blackman(distance / this.halfWidth);
      taps[tap] = weight;
      total += weight;
    }
    for (let tap = 0; tap < taps.length; tap += 1) taps[tap] = (taps[tap] ?? 0) / total;
    return taps;
  }
}

function finiteSample(sample: number): number {
  return Number.isFinite(sample) ? sample : 0;
}
