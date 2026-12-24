/** How long the audio carried to a new speaker takes to rise from silence. */
export const MOVED_FADE_IN_MILLISECONDS = 5;

/**
 * The samples given to the speaker that it has not played yet. The speaker only says how many
 * it still holds, and those are always the last ones it was given, so the rest are let go as
 * soon as it has played them. When the speaker moves to another device, these are what the
 * new one plays, so nothing is heard twice and nothing is skipped.
 */
export class UnplayedAudio {
  private chunks: Float32Array[] = [];
  private length = 0;

  add(samples: Float32Array): void {
    if (samples.length === 0) return;
    this.chunks.push(samples);
    this.length += samples.length;
  }

  /** Lets go of everything older than the `queued` samples the speaker still holds. */
  keepLast(queued: number): void {
    let oldest = this.chunks[0];
    while (oldest !== undefined && this.length - oldest.length >= queued) {
      this.chunks.shift();
      this.length -= oldest.length;
      oldest = this.chunks[0];
    }
  }

  /** The last `queued` samples in order, after which nothing is held. */
  take(queued: number): Float32Array {
    this.keepLast(queued);
    const kept = Math.min(queued, this.length);
    const unplayed = new Float32Array(kept);
    let skip = this.length - kept;
    let offset = 0;
    for (const chunk of this.chunks) {
      const from = Math.min(skip, chunk.length);
      skip -= from;
      unplayed.set(chunk.subarray(from), offset);
      offset += chunk.length - from;
    }
    this.clear();
    return unplayed;
  }

  clear(): void {
    this.chunks = [];
    this.length = 0;
  }
}

/** Joins pieces of audio that follow each other into one. */
export function joinedSamples(pieces: readonly Float32Array[]): Float32Array {
  const joined = new Float32Array(pieces.reduce((total, piece) => total + piece.length, 0));
  let offset = 0;
  for (const piece of pieces) {
    joined.set(piece, offset);
    offset += piece.length;
  }
  return joined;
}

/**
 * A raised-cosine rise from silence over the first `length` samples given to it, however they
 * are split, so audio that starts mid-word on a new device starts without a click.
 */
export class FadeIn {
  private position = 0;

  constructor(private readonly length: number) {}

  isDone(): boolean {
    return this.position >= this.length;
  }

  apply(samples: Float32Array): Float32Array {
    if (this.isDone()) return samples;
    const shaped = Float32Array.from(samples);
    for (let index = 0; index < shaped.length && !this.isDone(); index += 1) {
      const gain = 0.5 - 0.5 * Math.cos((Math.PI * (this.position + 1)) / (this.length + 1));
      shaped[index] = (shaped[index] ?? 0) * gain;
      this.position += 1;
    }
    return shaped;
  }
}
