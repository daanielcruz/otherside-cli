export const OPUS_SAMPLE_RATE = 48_000;
export const FRAME_MILLISECONDS = 20;
export const OPUS_FRAME_SAMPLES = frameSamples(OPUS_SAMPLE_RATE, FRAME_MILLISECONDS);

/** One encoded audio packet with its position in the stream (RTP sequence number). */
export interface AudioPacket {
  sequence: number;
  /** The RTP timestamp, in samples at 48 kHz; absent when the packet's source has none. */
  timestamp?: number;
  payload: Uint8Array;
}

/** What the outgoing sink receives: Opus packets of one frame, or raw PCM16 frames. */
export type OutgoingAudioFormat =
  | { encoding: "opus" }
  | { encoding: "pcm16"; sampleRate: number; frameMilliseconds: number };

export function frameSamples(sampleRate: number, milliseconds: number): number {
  const samples = (sampleRate * milliseconds) / 1000;
  if (!Number.isInteger(samples) || samples <= 0) {
    throw new Error(`${milliseconds} ms is not a whole number of samples at ${sampleRate} Hz`);
  }
  return samples;
}
