import type { Socket } from "node:net";
import { Duplex } from "node:stream";

const CLIENT_PREFACE_BYTES = 24;
const FRAME_HEADER_BYTES = 9;
const MESSAGE_PREFIX_BYTES = 5;
const FRAME_DATA = 0;
const FRAME_HEADERS = 1;
const FRAME_RST_STREAM = 3;
const FRAME_SETTINGS = 4;
const FRAME_PING = 6;
const FRAME_WINDOW_UPDATE = 8;
const FLAG_ACK = 0x1;
const FLAG_END_STREAM = 0x1;
const FLAG_PADDED = 0x8;
/** The receive window the peer is told: the protocol's default, never raised. */
const PEER_WINDOW = 65535;
const RETURN_THRESHOLD = Math.floor(PEER_WINDOW / 4);
const ROUND_TRIP_PROBE = Buffer.from("02041010090e0707", "hex");

/**
 * The window the HTTP/2 session keeps for itself under message credit, so its
 * own accounting never refuses what this layer allowed the peer to send.
 */
export const SESSION_OWN_WINDOW = 2 ** 31 - 1;

function frameHeader(length: number, type: number, flags: number, stream: number): Buffer {
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUIntBE(length, 0, 3);
  header.writeUInt8(type, 3);
  header.writeUInt8(flags, 4);
  header.writeUInt32BE(stream, 5);
  return header;
}

function windowUpdate(stream: number, increment: number): Buffer {
  const payload = Buffer.alloc(4);
  payload.writeUInt32BE(increment, 0);
  return Buffer.concat([frameHeader(4, FRAME_WINDOW_UPDATE, 0, stream), payload]);
}

const PROBE_FRAME = Buffer.concat([frameHeader(8, FRAME_PING, 0, 0), ROUND_TRIP_PROBE]);
const EMPTY_SETTINGS = frameHeader(0, FRAME_SETTINGS, 0, 0);

/**
 * Credit for one stream of length-prefixed messages: bytes are returned to the
 * peer as each message is read, a quarter window at a time, and a message
 * larger than what the peer may still send is granted whole, ahead of its bytes.
 */
class MessageStreamCredit {
  private held = 0;
  private unreturned = 0;
  private advanced = 0;
  private wanted = MESSAGE_PREFIX_BYTES;
  private readingPrefix = true;
  private readonly prefix = Buffer.alloc(MESSAGE_PREFIX_BYTES);

  /** The increments to send for a DATA frame of `size` flow-controlled bytes carrying `content`. */
  receive(content: Buffer, size: number): number[] {
    const increments: number[] = [];
    const note = (increment: number): void => {
      if (increment > 0) increments.push(increment);
    };
    this.held += size;
    note(this.read(size - content.length));
    let offset = 0;
    while (offset < content.length) {
      const taken = Math.min(content.length - offset, this.wanted);
      if (this.readingPrefix) {
        content.copy(this.prefix, MESSAGE_PREFIX_BYTES - this.wanted, offset, offset + taken);
      }
      note(this.read(taken));
      offset += taken;
      this.wanted -= taken;
      if (this.wanted > 0) continue;
      const bodyBytes = this.readingPrefix ? this.prefix.readUInt32BE(1) : 0;
      this.readingPrefix = bodyBytes === 0;
      this.wanted = bodyBytes === 0 ? MESSAGE_PREFIX_BYTES : bodyBytes;
      note(this.advanceFor(this.wanted));
    }
    return increments;
  }

  private advanceFor(wanted: number): number {
    const peerMaySend = PEER_WINDOW - (this.held + this.unreturned);
    if (wanted - this.held <= peerMaySend) return 0;
    this.advanced = Math.min(wanted, SESSION_OWN_WINDOW - PEER_WINDOW);
    return this.advanced;
  }

  private read(bytes: number): number {
    if (this.held === 0) return 0;
    this.held -= bytes;
    const covered = Math.min(bytes, this.advanced);
    this.advanced -= covered;
    this.unreturned += bytes - covered;
    if (this.unreturned < RETURN_THRESHOLD) return 0;
    const increment = this.unreturned;
    this.unreturned = 0;
    return increment;
  }
}

/** Splits a byte stream into whole HTTP/2 frames, keeping what is still incomplete. */
class FrameSplitter {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private skip = 0) {}

  /** The bytes that precede the first frame, then each whole frame. */
  take(chunk: Buffer): { lead: Buffer; frames: Buffer[] } {
    this.pending = Buffer.concat([this.pending, chunk]);
    const leadBytes = Math.min(this.skip, this.pending.length);
    const lead = this.pending.subarray(0, leadBytes);
    this.skip -= leadBytes;
    this.pending = this.pending.subarray(leadBytes);
    const frames: Buffer[] = [];
    while (this.skip === 0 && this.pending.length >= FRAME_HEADER_BYTES) {
      const total = FRAME_HEADER_BYTES + this.pending.readUIntBE(0, 3);
      if (this.pending.length < total) break;
      frames.push(this.pending.subarray(0, total));
      this.pending = this.pending.subarray(total);
    }
    return { lead, frames };
  }
}

/** Whether the peer ends its side of a stream with this frame. */
function endsStream(frame: Buffer): boolean {
  const type = frame.readUInt8(3);
  if (type === FRAME_RST_STREAM) return true;
  return (
    (type === FRAME_DATA || type === FRAME_HEADERS) && (frame.readUInt8(4) & FLAG_END_STREAM) !== 0
  );
}

/**
 * Stands between an HTTP/2 client session and its connection and takes over the
 * receive credit. The peer sees the default window and no settings; each DATA
 * frame returns its bytes on the connection at once when a round-trip probe
 * goes with it, otherwise a quarter window at a time, and each stream follows
 * its messages. The session's own window updates never reach the wire. Every
 * arrival is reported to `onRead` first.
 */
export function withMessageCredit(connection: Socket, onRead?: () => void): Duplex {
  const outbound = new FrameSplitter(CLIENT_PREFACE_BYTES);
  const inbound = new FrameSplitter();
  const streams = new Map<number, MessageStreamCredit>();
  let connectionUnreturned = 0;
  let probing = false;

  const creditFor = (frame: Buffer): Buffer[] => {
    const size = frame.length - FRAME_HEADER_BYTES;
    const stream = frame.readUInt32BE(5) & 0x7fffffff;
    const padded = (frame.readUInt8(4) & FLAG_PADDED) !== 0 && size > 0;
    const padding = padded ? frame.readUInt8(FRAME_HEADER_BYTES) : 0;
    const content = frame.subarray(
      FRAME_HEADER_BYTES + (padded ? 1 : 0),
      Math.max(FRAME_HEADER_BYTES + (padded ? 1 : 0), frame.length - padding),
    );
    const frames: Buffer[] = [];
    const probe = !probing;
    probing = true;
    connectionUnreturned += size;
    if (connectionUnreturned > 0 && (probe || connectionUnreturned >= RETURN_THRESHOLD)) {
      frames.push(windowUpdate(0, connectionUnreturned));
      connectionUnreturned = 0;
    }
    if (probe) frames.push(PROBE_FRAME);
    let credit = streams.get(stream);
    if (!credit) {
      credit = new MessageStreamCredit();
      streams.set(stream, credit);
    }
    for (const increment of credit.receive(content, size)) {
      frames.push(windowUpdate(stream, increment));
    }
    return frames;
  };

  const session = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      const { lead, frames } = outbound.take(chunk);
      const kept = frames.flatMap((frame) => {
        const type = frame.readUInt8(3);
        if (type === FRAME_WINDOW_UPDATE) return [];
        if (type === FRAME_SETTINGS && (frame.readUInt8(4) & FLAG_ACK) === 0) {
          return [EMPTY_SETTINGS];
        }
        return [frame];
      });
      const bytes = Buffer.concat([lead, ...kept]);
      if (bytes.length === 0) done();
      else connection.write(bytes, done);
    },
    final(done) {
      connection.end(done);
    },
    destroy(error, done) {
      connection.destroy();
      done(error);
    },
  });

  connection.on("data", (chunk: Buffer) => {
    onRead?.();
    for (const frame of inbound.take(chunk).frames) {
      const type = frame.readUInt8(3);
      if (type === FRAME_DATA) {
        connection.write(Buffer.concat(creditFor(frame)));
      } else if (
        type === FRAME_PING &&
        (frame.readUInt8(4) & FLAG_ACK) !== 0 &&
        frame.subarray(FRAME_HEADER_BYTES).equals(ROUND_TRIP_PROBE)
      ) {
        probing = false;
        continue;
      }
      if (endsStream(frame)) streams.delete(frame.readUInt32BE(5) & 0x7fffffff);
      session.push(frame);
    }
  });
  // A connection handed over paused stays paused when a listener is added.
  connection.resume();
  connection.once("end", () => session.push(null));
  connection.once("error", (error) => session.destroy(error));
  connection.once("close", () => session.destroy());
  return session;
}
