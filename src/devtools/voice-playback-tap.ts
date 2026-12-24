import { statSync } from "node:fs";
import { type FileHandle, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { devtoolPath } from "@/devtools/settings.ts";
import type { PlaybackTap } from "@/engine/voice/conversation/audio.ts";
import { Capped } from "@/engine/voice/conversation/playback-trace.ts";

/** Written but unflushed audio the tap holds before it drops instead: about 20 s at 48 kHz. */
export const TAP_BACKLOG_BYTES = 4 * 1024 * 1024;
const MARK_LIMIT = 10_000;
/** About 55 minutes of 20 ms pushes. */
const CHUNK_LIMIT = 200_000;
const BYTES_PER_SAMPLE = Float32Array.BYTES_PER_ELEMENT;

type TapOutput = { sampleRate: number; startedAt: string };

class FilePlaybackTap implements PlaybackTap {
  private readonly opened: Promise<FileHandle | null>;
  private tail: Promise<void>;
  private backlogBytes = 0;
  private kept = 0;
  private refused = 0;
  private dropped = 0;
  private readonly chunks = new Capped<[samples: number, atMs: number, afterSilence: 0 | 1]>(
    CHUNK_LIMIT,
  );
  private readonly clears = new Capped<{ sample: number; atMs: number }>(MARK_LIMIT);
  private readonly drops = new Capped<{ sample: number; atMs: number; samples: number }>(
    MARK_LIMIT,
  );

  constructor(
    audioPath: string,
    private readonly sidecarPath: string,
    private readonly output: TapOutput,
  ) {
    this.opened = open(audioPath, "w", 0o600).catch(() => null);
    this.tail = this.opened.then(() => this.writeSidecar());
  }

  pushed(
    samples: Float32Array,
    push: { atMs: number; afterSilence: boolean; refused: number },
  ): void {
    this.refused += push.refused;
    const bytes = samples.length * BYTES_PER_SAMPLE;
    if (bytes === 0) return;
    if (this.backlogBytes + bytes > TAP_BACKLOG_BYTES) {
      this.dropped += samples.length;
      this.drops.add({ sample: this.kept, atMs: push.atMs, samples: samples.length });
      return;
    }
    const chunk = Buffer.from(samples.buffer.slice(samples.byteOffset, samples.byteOffset + bytes));
    this.chunks.add([samples.length, Math.round(push.atMs * 10) / 10, push.afterSilence ? 1 : 0]);
    this.kept += samples.length;
    this.backlogBytes += bytes;
    this.tail = this.tail.then(async () => {
      await (await this.opened)?.write(chunk).catch(() => {});
      this.backlogBytes -= bytes;
    });
  }

  cleared(atMs: number): void {
    this.clears.add({ sample: this.kept, atMs });
  }

  async close(): Promise<void> {
    this.tail = this.tail.then(async () => {
      await this.writeSidecar();
      await (await this.opened)?.close().catch(() => {});
    });
    await this.tail;
  }

  private writeSidecar(): Promise<void> {
    const sidecar = {
      format: "f32le",
      sampleRate: this.output.sampleRate,
      channels: 1,
      startedAt: this.output.startedAt,
      samples: this.kept,
      refusedSamples: this.refused,
      droppedSamples: this.dropped,
      chunks: this.chunks.summary(),
      clears: this.clears.summary(),
      drops: this.drops.summary(),
    };
    return writeFile(this.sidecarPath, JSON.stringify(sidecar), { mode: 0o600 }).catch(() => {});
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The file a call's tap keeps its audio in, beside its sidecar named like it with `.json`. */
export function tapAudioPath(directory: string, startedAt: string): string {
  return join(directory, `voice-playback-${startedAt.replaceAll(":", "-")}.f32`);
}

/**
 * Opens the tap that keeps the samples a call gives its speaker, when `OTHERSIDE_VOICE_PLAYBACK_TAP`
 * names an existing directory; null otherwise, whatever else is set. Mono float32, little-endian,
 * written off the call's thread: when the disk falls behind, samples are dropped and counted.
 */
export function playbackTapOpener(): ((output: TapOutput) => PlaybackTap) | null {
  const directory = devtoolPath("voicePlaybackTap");
  if (directory === undefined || !isDirectory(directory)) return null;
  return (output) => {
    const audioPath = tapAudioPath(directory, output.startedAt);
    return new FilePlaybackTap(audioPath, audioPath.replace(/\.f32$/, ".json"), output);
  };
}
