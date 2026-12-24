import { crc32 } from "node:zlib";

/**
 * Bedrock streams replies in the AWS event-stream binary framing. Each frame:
 * total length (4), headers length (4), CRC32 of those 8 bytes (4), headers,
 * payload, CRC32 of everything before it (4). Integers are big-endian.
 */
const PRELUDE_BYTES = 12;
const TRAILER_BYTES = 4;

export interface EventStreamFrame {
  headers: Readonly<Record<string, string>>;
  payload: Uint8Array;
}

/** A frame the transport damaged; the stream cannot be trusted past it. */
export class EventStreamFramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventStreamFramingError";
  }
}

export async function* decodeEventStream(
  chunks: AsyncIterable<Uint8Array>,
): AsyncIterable<EventStreamFrame> {
  let buffer: Uint8Array = new Uint8Array(0);
  for await (const chunk of chunks) {
    buffer = concatBytes(buffer, chunk);
    while (buffer.length >= PRELUDE_BYTES) {
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const totalLength = view.getUint32(0);
      if (crc32(buffer.subarray(0, 8)) !== view.getUint32(8)) {
        throw new EventStreamFramingError("event stream prelude checksum mismatch");
      }
      if (totalLength < PRELUDE_BYTES + TRAILER_BYTES) {
        throw new EventStreamFramingError(`event stream frame length ${totalLength} is too short`);
      }
      if (buffer.length < totalLength) break;
      const frame = buffer.subarray(0, totalLength);
      buffer = buffer.slice(totalLength);
      yield parseFrame(frame);
    }
  }
  if (buffer.length > 0) throw new EventStreamFramingError("event stream ended mid-frame");
}

function parseFrame(frame: Uint8Array): EventStreamFrame {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const headersLength = view.getUint32(4);
  const messageEnd = frame.length - TRAILER_BYTES;
  if (crc32(frame.subarray(0, messageEnd)) !== view.getUint32(messageEnd)) {
    throw new EventStreamFramingError("event stream message checksum mismatch");
  }
  const headersEnd = PRELUDE_BYTES + headersLength;
  if (headersEnd > messageEnd) {
    throw new EventStreamFramingError("event stream headers overrun the frame");
  }
  return {
    headers: parseHeaders(frame.subarray(PRELUDE_BYTES, headersEnd)),
    payload: frame.subarray(headersEnd, messageEnd),
  };
}

const HEADER_VALUE_STRING = 7;
const decoder = new TextDecoder();

/** Fixed byte widths of the non-string header value types, by type byte. */
const FIXED_VALUE_BYTES: Readonly<Record<number, number>> = {
  0: 0,
  1: 0,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  8: 8,
  9: 16,
};

function parseHeaders(bytes: Uint8Array): Record<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headers: Record<string, string> = {};
  let offset = 0;
  while (offset < bytes.length) {
    const nameLength = view.getUint8(offset);
    const name = decoder.decode(bytes.subarray(offset + 1, offset + 1 + nameLength));
    offset += 1 + nameLength;
    const type = view.getUint8(offset);
    offset += 1;
    // Byte arrays (6) and strings (7) carry a two-byte length; every other type is fixed width.
    if (type === 6 || type === HEADER_VALUE_STRING) {
      const valueLength = view.getUint16(offset);
      const value = bytes.subarray(offset + 2, offset + 2 + valueLength);
      if (type === HEADER_VALUE_STRING) headers[name] = decoder.decode(value);
      offset += 2 + valueLength;
      continue;
    }
    const width = FIXED_VALUE_BYTES[type];
    if (width === undefined) {
      throw new EventStreamFramingError(`event stream header ${name} has unknown type ${type}`);
    }
    offset += width;
  }
  return headers;
}

function concatBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
  if (head.length === 0) return tail;
  const out = new Uint8Array(head.length + tail.length);
  out.set(head, 0);
  out.set(tail, head.length);
  return out;
}
