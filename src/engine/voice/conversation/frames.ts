/** Cuts a stream of float samples into frames of exactly `frameSize` samples. */
export class FrameAssembler {
  private pending: Float32Array;
  private filled = 0;

  constructor(readonly frameSize: number) {
    if (!Number.isInteger(frameSize) || frameSize <= 0) {
      throw new Error("audio frame size must be a positive whole number");
    }
    this.pending = new Float32Array(frameSize);
  }

  push(samples: Float32Array): Float32Array[] {
    const frames: Float32Array[] = [];
    let offset = 0;
    while (offset < samples.length) {
      const taken = Math.min(this.frameSize - this.filled, samples.length - offset);
      this.pending.set(samples.subarray(offset, offset + taken), this.filled);
      this.filled += taken;
      offset += taken;
      if (this.filled === this.frameSize) {
        frames.push(this.pending);
        this.pending = new Float32Array(this.frameSize);
        this.filled = 0;
      }
    }
    return frames;
  }

  clear(): void {
    this.filled = 0;
  }
}
