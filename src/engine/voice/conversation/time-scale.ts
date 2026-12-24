const HOP_MILLISECONDS = 10;
const SEARCH_RADIUS_MILLISECONDS = 10;
const COARSE_TARGET_RATE = 12_000;
const SILENCE_ENERGY = 1e-12;
const ENERGY_EPSILON = 1e-12;
const EMPTY_SAMPLES = new Float32Array(0);

/**
 * Streaming pitch-preserving time-scale processor (WSOLA) for mono float audio.
 * Blends 50%-overlapping Hann-windowed segments chosen by normalized cross-correlation
 * against each previous segment's natural continuation, keeping latency to ~30 ms.
 * At speed 1 it bypasses processing completely and returns input buffers untouched.
 */
export class TimeScaler {
  readonly passthrough: boolean;
  private readonly hopSize: number;
  private readonly frameSize: number;
  private readonly searchRadius: number;
  private readonly coarseStride: number;
  private readonly analysisHop: number;
  private readonly fadeIn: Float32Array;
  private readonly template: Float32Array;
  private buffer: Float32Array;
  private inputLength = 0;
  private initialized = false;
  private analysisPos = 0;
  private templateEnd = 0;

  constructor(
    readonly sampleRate: number,
    readonly speed: number,
  ) {
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
      throw new Error("time-scale sample rate must be a positive integer");
    }
    if (!Number.isFinite(speed) || speed <= 0) {
      throw new Error("time-scale speed must be a positive finite number");
    }
    this.passthrough = speed === 1;
    this.hopSize = Math.max(1, Math.round((sampleRate * HOP_MILLISECONDS) / 1000));
    this.frameSize = this.hopSize * 2;
    this.searchRadius = Math.max(1, Math.round((sampleRate * SEARCH_RADIUS_MILLISECONDS) / 1000));
    this.coarseStride = Math.max(1, Math.round(sampleRate / COARSE_TARGET_RATE));
    this.analysisHop = this.hopSize * speed;
    this.fadeIn = buildRaisedCosine(this.hopSize);
    this.template = new Float32Array(this.hopSize);
    this.buffer = new Float32Array(this.frameSize + this.searchRadius * 2 + this.hopSize * 4);
  }

  /** Algorithmic lookahead latency in milliseconds before steady output begins. */
  latencyMilliseconds(): number {
    if (this.passthrough) return 0;
    return ((this.frameSize + this.searchRadius) * 1000) / this.sampleRate;
  }

  /** Input and overlap samples currently held that have not yet been emitted. */
  bufferedSamples(): number {
    if (this.passthrough) return 0;
    if (!this.initialized) return this.inputLength;
    return this.hopSize + Math.max(0, this.inputLength - this.templateEnd);
  }

  push(input: Float32Array): Float32Array {
    if (this.passthrough) return input;
    if (input.length === 0) return EMPTY_SAMPLES;
    this.appendInput(input);
    const maxHops = Math.ceil(this.inputLength / this.analysisHop) + 2;
    const output = new Float32Array(maxHops * this.hopSize);
    let written = 0;

    if (!this.initialized) {
      if (this.inputLength < this.frameSize) return EMPTY_SAMPLES;
      output.set(this.buffer.subarray(0, this.hopSize), 0);
      written += this.hopSize;
      this.template.set(this.buffer.subarray(this.hopSize, this.frameSize));
      this.templateEnd = this.frameSize;
      this.analysisPos = this.analysisHop;
      this.initialized = true;
    }

    const requiredAhead = this.searchRadius + this.frameSize;
    while (Math.round(this.analysisPos) + requiredAhead <= this.inputLength) {
      const nominal = Math.round(this.analysisPos);
      const minCandidate = Math.max(0, nominal - this.searchRadius);
      const maxCandidate = Math.min(this.inputLength - this.frameSize, nominal + this.searchRadius);
      const best = this.findBestMatch(nominal, minCandidate, maxCandidate);
      this.synthesizeHop(best, output, written);
      written += this.hopSize;
      this.analysisPos += this.analysisHop;
    }

    this.compact();
    return written === 0 ? EMPTY_SAMPLES : output.subarray(0, written);
  }

  /** Emits all remaining buffered samples cleanly at the end of a reply and resets state. */
  flush(): Float32Array {
    if (this.passthrough) return EMPTY_SAMPLES;
    if (!this.initialized) {
      if (this.inputLength === 0) return EMPTY_SAMPLES;
      const tail = this.buffer.slice(0, this.inputLength);
      this.reset();
      return tail;
    }

    const extraHops = Math.max(
      0,
      Math.ceil((this.inputLength - this.analysisPos) / this.analysisHop) + 1,
    );
    const tailCapacity =
      extraHops * this.hopSize + this.hopSize + Math.max(0, this.inputLength - this.templateEnd);
    const output = new Float32Array(tailCapacity);
    let written = 0;

    while (Math.round(this.analysisPos) <= this.inputLength - this.frameSize) {
      const nominal = Math.round(this.analysisPos);
      const minCandidate = Math.max(0, nominal - this.searchRadius);
      const maxCandidate = Math.min(this.inputLength - this.frameSize, nominal + this.searchRadius);
      const best = this.findBestMatch(nominal, minCandidate, maxCandidate);
      this.synthesizeHop(best, output, written);
      written += this.hopSize;
      this.analysisPos += this.analysisHop;
    }

    output.set(this.template, written);
    written += this.hopSize;

    if (this.templateEnd < this.inputLength) {
      const remainder = this.buffer.subarray(this.templateEnd, this.inputLength);
      output.set(remainder, written);
      written += remainder.length;
    }

    this.reset();
    return written === 0 ? EMPTY_SAMPLES : output.subarray(0, written);
  }

  reset(): void {
    this.inputLength = 0;
    this.initialized = false;
    this.analysisPos = 0;
    this.templateEnd = 0;
    this.template.fill(0);
  }

  private appendInput(input: Float32Array): void {
    const needed = this.inputLength + input.length;
    if (needed > this.buffer.length) {
      let nextCapacity = this.buffer.length;
      while (nextCapacity < needed) nextCapacity *= 2;
      const grown = new Float32Array(nextCapacity);
      grown.set(this.buffer.subarray(0, this.inputLength));
      this.buffer = grown;
    }
    const base = this.inputLength;
    for (let index = 0; index < input.length; index += 1) {
      const sample = input[index] ?? 0;
      this.buffer[base + index] = Number.isFinite(sample) ? sample : 0;
    }
    this.inputLength = needed;
  }

  private findBestMatch(nominal: number, minCandidate: number, maxCandidate: number): number {
    const clampedNominal = Math.max(minCandidate, Math.min(maxCandidate, nominal));
    if (minCandidate >= maxCandidate) return clampedNominal;

    let templateEnergy = 0;
    for (let index = 0; index < this.hopSize; index += this.coarseStride) {
      const sample = this.template[index] ?? 0;
      templateEnergy += sample * sample;
    }
    if (templateEnergy <= SILENCE_ENERGY) return clampedNominal;

    let bestOffset = clampedNominal;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let offset = minCandidate; offset <= maxCandidate; offset += this.coarseStride) {
      const score = this.correlationScore(offset, this.coarseStride);
      if (score > bestScore) {
        bestScore = score;
        bestOffset = offset;
      }
    }

    if (this.coarseStride === 1) return bestOffset;

    const fineStart = Math.max(minCandidate, bestOffset - this.coarseStride);
    const fineEnd = Math.min(maxCandidate, bestOffset + this.coarseStride);
    let fineBest = bestOffset;
    let fineBestScore = Number.NEGATIVE_INFINITY;
    for (let offset = fineStart; offset <= fineEnd; offset += 1) {
      const score = this.correlationScore(offset, 1);
      if (score > fineBestScore) {
        fineBestScore = score;
        fineBest = offset;
      }
    }
    return fineBest;
  }

  private correlationScore(offset: number, stride: number): number {
    let dot = 0;
    let energy = 0;
    const buffer = this.buffer;
    const template = this.template;
    const hopSize = this.hopSize;
    for (let index = 0; index < hopSize; index += stride) {
      const target = template[index] ?? 0;
      const candidate = buffer[offset + index] ?? 0;
      dot += target * candidate;
      energy += candidate * candidate;
    }
    return dot / Math.sqrt(energy + ENERGY_EPSILON);
  }

  private synthesizeHop(best: number, output: Float32Array, outOffset: number): void {
    const buffer = this.buffer;
    const template = this.template;
    const fadeIn = this.fadeIn;
    const hopSize = this.hopSize;
    for (let index = 0; index < hopSize; index += 1) {
      const weight = fadeIn[index] ?? 0;
      output[outOffset + index] =
        (1 - weight) * (template[index] ?? 0) + weight * (buffer[best + index] ?? 0);
    }
    template.set(buffer.subarray(best + hopSize, best + this.frameSize));
    this.templateEnd = best + this.frameSize;
  }

  private compact(): void {
    const discard = Math.max(
      0,
      Math.min(Math.floor(this.analysisPos) - this.searchRadius, this.templateEnd),
    );
    if (discard <= 0) return;
    this.buffer.copyWithin(0, discard, this.inputLength);
    this.inputLength -= discard;
    this.analysisPos -= discard;
    this.templateEnd -= discard;
  }
}

function buildRaisedCosine(length: number): Float32Array {
  const weights = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    weights[index] = 0.5 * (1 - Math.cos((Math.PI * (index + 0.5)) / length));
  }
  return weights;
}
