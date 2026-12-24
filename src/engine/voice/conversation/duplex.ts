import type { DuplexMode } from "@/kernel/std/types/voice-duplex.ts";

/** Time after playback goes quiet before a half-duplex microphone is heard again. */
export const ECHO_TAIL_MILLISECONDS = 300;

/** What a conversation actually runs with, which the interface states. */
export interface DuplexState {
  requested: DuplexMode;
  microphoneDuringPlayback: boolean;
  echoCancellation: boolean;
  /** `full` was asked for and no canceller was available, so the conversation runs half duplex. */
  fellBackToHalf: boolean;
}

export function resolveDuplex(requested: DuplexMode, echoCancellation: boolean): DuplexState {
  const fellBackToHalf = requested === "full" && !echoCancellation;
  return {
    requested,
    microphoneDuringPlayback:
      requested === "headphones" || (requested === "full" && !fellBackToHalf),
    echoCancellation,
    fellBackToHalf,
  };
}

/** Decides, frame by frame, whether a half-duplex microphone may be heard. */
export class EchoGate {
  private quietSince = Number.NEGATIVE_INFINITY;
  private playing = false;

  constructor(private readonly now: () => number) {}

  isOpen(playbackAudible: boolean): boolean {
    const time = this.now();
    if (playbackAudible) {
      this.playing = true;
      return false;
    }
    if (this.playing) {
      this.playing = false;
      this.quietSince = time;
    }
    return time - this.quietSince >= ECHO_TAIL_MILLISECONDS;
  }

  /** The user interrupted on purpose: they are heard at once, without the tail. */
  release(): void {
    this.playing = false;
    this.quietSince = Number.NEGATIVE_INFINITY;
  }
}
