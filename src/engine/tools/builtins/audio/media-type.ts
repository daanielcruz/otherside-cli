const MPEG1_LAYER3_BITRATES = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
] as const;
const MPEG2_LAYER3_BITRATES = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
] as const;
const SAMPLE_RATES = [44100, 48000, 32000] as const;

const ID3_HEADER_BYTES = 10;
const ID3_FOOTER_BYTES = 10;
// MPEG-1 at 320 kbps over 32 kHz and MPEG-2.5 at 160 kbps over 8 kHz both
// span 1440 bytes, plus one padding byte.
const LONGEST_FRAME_BYTES = 1441;
/** Enough bytes from the first frame on to hold two complete frames of any size. */
export const FRAME_PAIR_BYTES = 2 * LONGEST_FRAME_BYTES;

function ascii(text: string): readonly number[] {
  return Array.from(text, (char) => char.charCodeAt(0));
}

/** Formats known by their header that analysis does not accept, each with its identifying bytes. */
const UNSUPPORTED_SIGNATURES = [
  { format: "MP4/M4A/MOV (ISO media)", marks: [{ at: 4, bytes: ascii("ftyp") }] },
  {
    format: "WAV (RIFF/WAVE)",
    marks: [
      { at: 0, bytes: ascii("RIFF") },
      { at: 8, bytes: ascii("WAVE") },
    ],
  },
  { format: "Ogg", marks: [{ at: 0, bytes: ascii("OggS") }] },
  { format: "FLAC", marks: [{ at: 0, bytes: ascii("fLaC") }] },
  { format: "WebM/Matroska", marks: [{ at: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] }] },
] as const;

export type UnsupportedAudioFormat = (typeof UNSUPPORTED_SIGNATURES)[number]["format"];

/** Bytes from the start of the file that tell every recognized format apart. */
export const AUDIO_HEADER_BYTES = Math.max(
  ID3_HEADER_BYTES,
  ...UNSUPPORTED_SIGNATURES.flatMap((signature) =>
    signature.marks.map((mark) => mark.at + mark.bytes.length),
  ),
);

export type AudioHeader =
  | { kind: "mpeg"; framesAt: number }
  | { kind: "unsupported"; format: UnsupportedAudioFormat }
  | { kind: "unknown" };

function frameLength(bytes: Uint8Array, offset: number): number | undefined {
  const sync = bytes[offset];
  const flags = bytes[offset + 1];
  const rate = bytes[offset + 2];
  const channel = bytes[offset + 3];
  if (sync !== 0xff || flags === undefined || rate === undefined || channel === undefined) return;
  const version = (flags >> 3) & 3;
  const layer = (flags >> 1) & 3;
  if ((flags & 0xe0) !== 0xe0 || version === 1 || layer !== 1 || (channel & 3) === 2) return;
  const bitrateIndex = rate >> 4;
  const sampleRateIndex = (rate >> 2) & 3;
  const bitrate = (version === 3 ? MPEG1_LAYER3_BITRATES : MPEG2_LAYER3_BITRATES)[bitrateIndex];
  const baseRate = SAMPLE_RATES[sampleRateIndex];
  if (!bitrate || !baseRate) return;
  const divisor = version === 3 ? 1 : 2;
  const sampleRate = baseRate / (version === 0 ? 4 : divisor);
  const coefficient = version === 3 ? 144 : 72;
  return Math.floor((coefficient * bitrate * 1000) / sampleRate) + ((rate >> 1) & 1);
}

function framesOffset(header: Uint8Array): number | undefined {
  if (header[0] !== 0x49 || header[1] !== 0x44 || header[2] !== 0x33) return 0;
  if (header.length < ID3_HEADER_BYTES) return;
  const version = header[3];
  if (version !== 2 && version !== 3 && version !== 4) return;
  if (header[4] === 0xff) return;
  let size = 0;
  for (let index = 6; index < ID3_HEADER_BYTES; index++) {
    const value = header[index];
    if (value === undefined || value >= 128) return;
    size = size * 128 + value;
  }
  const footer = version === 4 && ((header[5] ?? 0) & 0x10) !== 0 ? ID3_FOOTER_BYTES : 0;
  return ID3_HEADER_BYTES + size + footer;
}

function unsupportedFormat(header: Uint8Array): UnsupportedAudioFormat | undefined {
  return UNSUPPORTED_SIGNATURES.find((signature) =>
    signature.marks.every((mark) =>
      mark.bytes.every((byte, index) => header[mark.at + index] === byte),
    ),
  )?.format;
}

/**
 * What the first `AUDIO_HEADER_BYTES` of a file say: where its MPEG frames
 * should start, or which other format it is.
 */
export function readAudioHeader(header: Uint8Array): AudioHeader {
  const format = unsupportedFormat(header);
  if (format) return { kind: "unsupported", format };
  const framesAt = framesOffset(header);
  return framesAt === undefined ? { kind: "unknown" } : { kind: "mpeg", framesAt };
}

/** An ID3 tag alone is not audio: require two complete, consecutive Layer III frames. */
export function startsWithFramePair(bytes: Uint8Array): boolean {
  const firstLength = frameLength(bytes, 0);
  if (!firstLength) return false;
  const secondLength = frameLength(bytes, firstLength);
  return !!secondLength && firstLength + secondLength <= bytes.length;
}

/** The media type of a whole file's bytes, when they are MP3. */
export function sniffAudioMediaType(bytes: Uint8Array): "audio/mpeg" | undefined {
  const header = readAudioHeader(bytes);
  if (header.kind !== "mpeg") return;
  return startsWithFramePair(bytes.subarray(header.framesAt)) ? "audio/mpeg" : undefined;
}
