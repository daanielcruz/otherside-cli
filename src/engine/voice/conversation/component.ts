import { floatBytes, floatSamples, hasFunctions, loadAudioAddon } from "@/engine/voice/addon.ts";
import { sharedAudioProcess } from "@/engine/voice/audio-process/index.ts";
import { listAudioDevices } from "@/engine/voice/audio-process/listing.ts";
import type { AudioProcess } from "@/engine/voice/audio-process/supervisor.ts";
import type {
  VoiceIo,
  VoiceIoListener,
  VoiceIoRequest,
} from "@/engine/voice/audio-process/types.ts";
import { openVoiceIo } from "@/engine/voice/audio-process/voice-io.ts";
import type { AudioDeviceList } from "@/kernel/std/types/audio-device.ts";

export type { VoiceIo, VoiceIoListener, VoiceIoRequest };

export interface OpusEncoder {
  /** One 20 ms frame of 960 samples at 48 kHz in, one packet out. */
  encode(frame: Float32Array): Uint8Array;
}

export interface OpusDecoder {
  /** One packet in, 20 ms at 48 kHz out; `null` conceals a lost packet. */
  decode(packet: Uint8Array | null): Float32Array;
  /** Recovers a lost packet from in-band FEC carried inside the following packet. */
  decodeFec?(nextPacket: Uint8Array): Float32Array;
}

/**
 * What a conversation's audio runs on: the devices live in the audio process, which the cli
 * never waits on; the Opus codec runs here, in the addon, and touches no device.
 */
export interface AudioComponent {
  listDevices(): Promise<AudioDeviceList>;
  openVoiceIo(request: VoiceIoRequest, listener: VoiceIoListener): Promise<VoiceIo>;
  createOpusEncoder(): OpusEncoder;
  createOpusDecoder(): OpusDecoder;
}

interface NativeCodec {
  OpusEncoder: new () => { encode(frame: Buffer): Buffer };
  OpusDecoder: new () => {
    decode(packet: Buffer | null): Buffer;
    decodeFec?(nextPacket: Buffer): Buffer;
  };
}

export const CODEC_EXPORTS = ["OpusEncoder", "OpusDecoder"] as const;

/** The addon's Opus codec, or null when the addon lacks it. */
export function codecFrom(
  addon: unknown,
): Pick<AudioComponent, "createOpusEncoder" | "createOpusDecoder"> | null {
  if (!hasFunctions(addon, CODEC_EXPORTS)) return null;
  // The guard proved both constructors are present; their signatures are the addon's contract.
  const native = addon as unknown as NativeCodec;
  return {
    createOpusEncoder() {
      const encoder = new native.OpusEncoder();
      return { encode: (frame) => encoder.encode(floatBytes(frame)) };
    },
    createOpusDecoder() {
      const decoder = new native.OpusDecoder();
      return {
        decode: (packet) => floatSamples(decoder.decode(packet ? Buffer.from(packet) : null)),
        ...(typeof decoder.decodeFec === "function"
          ? { decodeFec: (next) => floatSamples(decoder.decodeFec!(Buffer.from(next))) }
          : {}),
      };
    },
  };
}

/** The devices in `audio`, the codec from `addon`; null without the codec (refuse before opening). */
export function audioComponentOf(audio: AudioProcess, addon: unknown): AudioComponent | null {
  const codec = codecFrom(addon);
  if (codec === null) return null;
  return {
    listDevices: () => listAudioDevices(audio),
    openVoiceIo: (request, listener) => openVoiceIo(audio, request, listener),
    ...codec,
  };
}

export function loadAudioComponent(): AudioComponent | null {
  return audioComponentOf(sharedAudioProcess(), loadAudioAddon());
}
