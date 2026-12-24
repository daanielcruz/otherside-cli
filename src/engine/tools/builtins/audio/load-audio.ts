import { constants } from "node:buffer";
import type { AudioAnalysisInput } from "@/engine/contract/audio-analysis.ts";
import {
  AUDIO_HEADER_BYTES,
  FRAME_PAIR_BYTES,
  readAudioHeader,
  sniffAudioMediaType,
  startsWithFramePair,
  type UnsupportedAudioFormat,
} from "@/engine/tools/builtins/audio/media-type.ts";
import type { RegularFile } from "@/kernel/std/fs/read-regular-file.ts";
import { formatBytes } from "@/kernel/std/text/format.ts";

const INVALID_AUDIO = "Invalid or unsupported audio: expected an MP3 file (audio/mpeg)";

export type LoadedAudio = Pick<AudioAnalysisInput, "data" | "mediaType">;

function unsupportedFormatMessage(format: UnsupportedAudioFormat): string {
  return `Unsupported audio format: detected ${format}. Only MP3 (audio/mpeg) is accepted for now; extract the audio to an MP3 file and pass that file instead.`;
}

/** Base64 spends four characters on every three bytes, the last group padded. */
function base64Length(byteLength: number): number {
  return 4 * Math.ceil(byteLength / 3);
}

/** The audio travels as one base64 string, so its encoding must fit the runtime's longest string. */
function assertEncodable(byteLength: number): void {
  const encodedLength = base64Length(byteLength);
  if (encodedLength <= constants.MAX_STRING_LENGTH) return;
  throw new Error(
    `Audio file too large to encode on this machine: ${formatBytes(byteLength)} of audio needs ${encodedLength.toLocaleString("en-US")} base64 characters, but a string in this runtime holds at most ${constants.MAX_STRING_LENGTH.toLocaleString("en-US")}. This is a local platform limit, not an API limit.`,
  );
}

/**
 * Accepts or rejects the file by its header and size before reading it whole,
 * so a file that cannot be analyzed is never loaded.
 */
export async function loadAudio(file: RegularFile): Promise<LoadedAudio> {
  if (file.size === 0) throw new Error("Audio file is empty");
  const header = readAudioHeader(await file.readAt(0, AUDIO_HEADER_BYTES));
  if (header.kind === "unsupported") throw new Error(unsupportedFormatMessage(header.format));
  if (
    header.kind === "unknown" ||
    !startsWithFramePair(await file.readAt(header.framesAt, FRAME_PAIR_BYTES))
  ) {
    throw new Error(INVALID_AUDIO);
  }
  assertEncodable(file.size);
  const bytes = await file.readAll();
  // The file can change after its header was read: what is sent is what was checked.
  const mediaType = sniffAudioMediaType(bytes);
  if (!mediaType) throw new Error(INVALID_AUDIO);
  assertEncodable(bytes.length);
  return { data: bytes.toString("base64"), mediaType };
}
