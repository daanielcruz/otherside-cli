import type { AudioDevice, AudioDirection } from "@/kernel/std/types/audio-device.ts";

export interface VoiceIoRequest {
  /** Device ids; omitted means the system default. */
  input?: string;
  output?: string;
  echoCancellation: boolean;
  queueLimitMilliseconds: number;
}

export interface VoiceIoListener {
  onInput(samples: Float32Array): void;
  /** A named or current device went away; audio continues on the system default. */
  onDeviceFallback(direction: AudioDirection, device: AudioDevice): void;
  onError(message: string): void;
  /** The audio process ended or hung and was ended: both devices are gone for good. */
  onLost(message: string): void;
}

/**
 * One microphone and one speaker opened together in the audio process, so a canceller can see
 * what is played. Nothing here waits on a device: what changes a device is a request answered
 * later, and what reads the speaker answers from its last report.
 */
export interface VoiceIo {
  readonly inputRate: number;
  readonly outputRate: number;
  /** Whether the system's echo canceller is running on this input. */
  readonly echoCancellation: boolean;
  /** Rejects when the device refuses; a process that ended is told through `onLost` instead. */
  openInput(): Promise<void>;
  closeInput(): Promise<void>;
  /**
   * Queues samples at `outputRate`; returns how many fit under the queue limit. Samples that
   * continue a reply already playing say so; `localTimeScaled` disables native catch-up scaling.
   */
  write(
    samples: Float32Array,
    placement?: { continuesReply: boolean; localTimeScaled?: boolean },
  ): number;
  /** Marks the end of a reply stream so buffered tails play immediately. */
  flush?(): void;
  /** Current adaptive native prefill target in milliseconds, or 0 when unavailable. */
  targetMilliseconds?(): number;
  /** Whether the native playout controller is currently re-buffering after a mid-reply stall. */
  isRebuffering?(): boolean;
  /** Native playout telemetry snapshot for diagnostics and adaptive thresholds. */
  telemetry?(): { underruns: number; targetMs: number; periodSamples: number };
  /** Drops everything queued, silent within one device period; resolves with how much went unplayed. */
  clear(): Promise<number>;
  queuedSamples(): number;
  /** Recent output level, 0 to 1. */
  level(): number;
  /** Releases both devices; resolves once they are, or once the process holding them has ended. */
  stop(): Promise<void>;
}
