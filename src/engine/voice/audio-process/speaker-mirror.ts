import type { SpeakerStatus } from "./protocol.ts";

/**
 * The cli's view of a speaker queue that lives in the audio process. The process reports the
 * queue in its heartbeat a few milliseconds late; what was written since, and not yet counted
 * there, is added back. The estimate never falls below what the speaker truly holds: the samples
 * the device played since the report are the only ones it misses.
 */
export class SpeakerMirror {
  private written = 0;
  private reported: SpeakerStatus | null = null;
  private clears = 0;
  /** Samples written since the last clear the process has not yet reported. */
  private writtenSinceClear = 0;

  constructor(private readonly capacity: number) {}

  /** How many of `length` samples fit under the queue's bound now. */
  room(length: number): number {
    return Math.max(0, Math.min(length, this.capacity - this.queued()));
  }

  wrote(samples: number): void {
    this.written += samples;
    this.writtenSinceClear += samples;
  }

  cleared(): void {
    this.clears += 1;
    this.writtenSinceClear = 0;
  }

  report(status: SpeakerStatus): void {
    this.reported = status;
  }

  queued(): number {
    const status = this.reported;
    if (status === null || status.clears < this.clears) return this.writtenSinceClear;
    return status.queued + Math.max(0, this.written - status.received);
  }

  level(): number {
    const status = this.reported;
    return status === null || status.clears < this.clears ? 0 : status.level;
  }

  targetMs(): number {
    const status = this.reported;
    return status === null || status.clears < this.clears ? 0 : status.targetMs;
  }

  periodSamples(): number {
    const status = this.reported;
    return status === null || status.clears < this.clears ? 0 : status.periodSamples;
  }

  underruns(): number {
    return this.reported?.underruns ?? 0;
  }

  isRebuffering(): boolean {
    const status = this.reported;
    return status !== null && status.clears >= this.clears && status.rebuffering;
  }
}
