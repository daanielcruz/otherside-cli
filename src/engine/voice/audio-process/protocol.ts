/**
 * The frames between the cli and the audio process (`native/audio-capture/src/bin/audio-process`),
 * both ways over the child's stdin and stdout: `u32 LE length | u8 kind | payload`, the length
 * covering the kind and the payload. Requests, replies and events are JSON; audio and status are
 * little-endian binary.
 */

/** What the cli sends. */
export const OutgoingKind = { request: 1, play: 2, flush: 3 } as const;
/** What the audio process sends. */
export const IncomingKind = { reply: 1, event: 2, microphone: 3, capture: 4, status: 5 } as const;

const PLAY_FLAG_CONTINUES_REPLY = 1 << 0;
const PLAY_FLAG_LOCAL_TIME_SCALED = 1 << 1;
const STATUS_FLAG_REBUFFERING = 1 << 0;

export const AUDIO_METHODS = [
  "open",
  "microphone",
  "close",
  "clear",
  "list",
  "startCapture",
  "stopCapture",
] as const;
export type AudioMethod = (typeof AUDIO_METHODS)[number];

const HEADER_BYTES = 5;
const SESSION_BYTES = 4;
const MIN_STATUS_BYTES = 28;
const EXTENDED_STATUS_BYTES = 38;
const LISTING_STALL_STATUS_BYTES = 42;

export interface Frame {
  kind: number;
  payload: Uint8Array;
}

/** What the audio process last said of the open speaker; `session` is 0 while none is open. */
export interface SpeakerStatus {
  session: number;
  /** Clears of the session's queue it has carried out. */
  clears: number;
  /** Samples it has received for the session's speaker, whether they fit or not. */
  received: number;
  queued: number;
  level: number;
  /** How long a device thread has been inside its current call to the audio system. */
  stalledMs: number;
  underruns: number;
  targetMs: number;
  periodSamples: number;
  rebuffering: boolean;
  /** How long the device-listing thread has been inside its current call. */
  listingStalledMs: number;
}

function header(kind: number, payloadBytes: number): Uint8Array {
  const bytes = new Uint8Array(HEADER_BYTES + payloadBytes);
  new DataView(bytes.buffer).setUint32(0, payloadBytes + 1, true);
  bytes[4] = kind;
  return bytes;
}

export function requestFrame(id: number, method: AudioMethod, params: object): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify({ id, method, params }));
  const bytes = header(OutgoingKind.request, body.length);
  bytes.set(body, HEADER_BYTES);
  return bytes;
}

/** `u32 session | u8 flags | f32…`: samples for the session's speaker. */
export function playFrame(
  session: number,
  samples: Float32Array,
  continuesReply: boolean,
  localTimeScaled = false,
): Uint8Array {
  const bytes = header(OutgoingKind.play, SESSION_BYTES + 1 + samples.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint32(HEADER_BYTES, session, true);
  let flags = 0;
  if (continuesReply) flags |= PLAY_FLAG_CONTINUES_REPLY;
  if (localTimeScaled) flags |= PLAY_FLAG_LOCAL_TIME_SCALED;
  bytes[HEADER_BYTES + SESSION_BYTES] = flags;
  const start = HEADER_BYTES + SESSION_BYTES + 1;
  for (let index = 0; index < samples.length; index += 1) {
    view.setFloat32(start + index * 4, samples[index] ?? 0, true);
  }
  return bytes;
}

/** `u32 session`: marks the end of a reply stream so buffered tails play out immediately. */
export function flushFrame(session: number): Uint8Array {
  const bytes = header(OutgoingKind.flush, SESSION_BYTES);
  new DataView(bytes.buffer).setUint32(HEADER_BYTES, session, true);
  return bytes;
}

/** Cuts a byte stream into whole frames, holding a partial one until the rest arrives. */
export class FrameReader {
  private pending: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): Frame[] {
    const bytes = this.joined(chunk);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frames: Frame[] = [];
    let offset = 0;
    while (bytes.length - offset >= 4) {
      const length = view.getUint32(offset, true);
      if (length === 0) throw new Error("the audio process sent an empty frame");
      if (bytes.length - offset - 4 < length) break;
      frames.push({
        kind: bytes[offset + 4] ?? 0,
        payload: bytes.slice(offset + HEADER_BYTES, offset + 4 + length),
      });
      offset += 4 + length;
    }
    this.pending = bytes.slice(offset);
    return frames;
  }

  private joined(chunk: Uint8Array): Uint8Array {
    if (this.pending.length === 0) return chunk;
    const joined = new Uint8Array(this.pending.length + chunk.length);
    joined.set(this.pending);
    joined.set(chunk, this.pending.length);
    return joined;
  }
}

/** A frame of samples: the session it belongs to and its samples, copied out aligned. */
export function sessionSamples(payload: Uint8Array): { session: number; samples: Float32Array } {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = Math.floor((payload.byteLength - SESSION_BYTES) / 4);
  const samples = new Float32Array(Math.max(0, count));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = view.getFloat32(SESSION_BYTES + index * 4, true);
  }
  return { session: view.getUint32(0, true), samples };
}

export function speakerStatus(payload: Uint8Array): SpeakerStatus | null {
  if (payload.byteLength < MIN_STATUS_BYTES) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const hasExtended = payload.byteLength >= EXTENDED_STATUS_BYTES;
  const flags = hasExtended ? view.getUint16(36, true) : 0;
  return {
    session: view.getUint32(0, true),
    clears: view.getUint32(4, true),
    received: view.getFloat64(8, true),
    queued: view.getUint32(16, true),
    level: view.getFloat32(20, true),
    stalledMs: view.getUint32(24, true),
    underruns: hasExtended ? view.getUint32(28, true) : 0,
    targetMs: hasExtended ? view.getUint16(32, true) : 0,
    periodSamples: hasExtended ? view.getUint16(34, true) : 0,
    rebuffering: (flags & STATUS_FLAG_REBUFFERING) !== 0,
    listingStalledMs:
      payload.byteLength >= LISTING_STALL_STATUS_BYTES ? view.getUint32(38, true) : 0,
  };
}

export function jsonPayload(payload: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(payload));
}
