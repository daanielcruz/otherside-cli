export interface EncodedPcm {
  pcm: Buffer;
  level: number;
}

/** Float samples in [-1, 1] to signed 16-bit little-endian PCM, clamped. */
export function encodePcm16(samples: ArrayLike<number>): Buffer {
  const pcm = Buffer.allocUnsafe(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    pcm.writeInt16LE(Math.round(sample < 0 ? sample * 32768 : sample * 32767), index * 2);
  }
  return pcm;
}

/** Signed 16-bit little-endian PCM to float samples; a trailing odd byte is ignored. */
export function decodePcm16(pcm: Uint8Array): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Float32Array(Math.floor(pcm.byteLength / 2));
  for (let index = 0; index < samples.length; index += 1) {
    const value = view.getInt16(index * 2, true);
    samples[index] = value < 0 ? value / 32768 : value / 32767;
  }
  return samples;
}

export class Pcm16Resampler {
  private readonly ratio: number;
  private samples: number[] = [];
  private position = 0;

  constructor(sourceRate: number, targetRate: number) {
    if (sourceRate <= 0 || targetRate <= 0) throw new Error("audio sample rates must be positive");
    this.ratio = sourceRate / targetRate;
  }

  push(input: Float32Array): EncodedPcm {
    let energy = 0;
    for (const sample of input) {
      const finite = Number.isFinite(sample) ? sample : 0;
      this.samples.push(finite);
      energy += finite * finite;
    }
    const output: number[] = [];
    while (this.position + 1 < this.samples.length) {
      const left = Math.floor(this.position);
      const fraction = this.position - left;
      const a = this.samples[left] ?? 0;
      const b = this.samples[left + 1] ?? a;
      output.push(a + (b - a) * fraction);
      this.position += this.ratio;
    }
    const consumed = Math.min(Math.floor(this.position), this.samples.length);
    if (consumed > 0) {
      this.samples.splice(0, consumed);
      this.position -= consumed;
    }
    const pcm = encodePcm16(output);
    // RMS in 16-bit sample units, normalized against 2000 with a sqrt curve
    // so quiet speech still spans the visualizer's full range.
    const rms = input.length > 0 ? Math.sqrt(energy / input.length) * 32768 : 0;
    return {
      pcm,
      level: Math.sqrt(Math.min(rms / 2000, 1)),
    };
  }
}
