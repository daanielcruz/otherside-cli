import { afterEach, describe, expect, it } from "bun:test";
import http2 from "node:http2";
import type { AddressInfo, Socket } from "node:net";
import { Duplex } from "node:stream";
import { withMessageCredit } from "@/engine/transport/http2-message-credit.ts";
import { connectHttp2 } from "@/engine/transport/http2-session.ts";
import replay from "./fixtures/message-credit-replay.json";

interface Recorded {
  messageBytes: number[];
  arrivals: (number | string)[];
  connectionIncrements: number[];
  streamIncrements: number[];
  probes: number;
}

function header(length: number, type: number, flags: number, stream: number): Buffer {
  const out = Buffer.alloc(9);
  out.writeUIntBE(length, 0, 3);
  out.writeUInt8(type, 3);
  out.writeUInt8(flags, 4);
  out.writeUInt32BE(stream, 5);
  return out;
}

const PROBE = Buffer.from("02041010090e0707", "hex");

interface SentFrame {
  type: number;
  stream: number;
  payload: Buffer;
}

function framesIn(bytes: Buffer): SentFrame[] {
  const frames: SentFrame[] = [];
  for (let at = 0; at < bytes.length; ) {
    const length = bytes.readUIntBE(at, 3);
    frames.push({
      type: bytes.readUInt8(at + 3),
      stream: bytes.readUInt32BE(at + 5),
      payload: bytes.subarray(at + 9, at + 9 + length),
    });
    at += 9 + length;
  }
  return frames;
}

/** A connection whose far end is this test: what is written to it is kept, and it can be fed. */
function connectionStub(): { connection: Socket; written: Buffer[] } {
  const written: Buffer[] = [];
  const connection = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) {
      written.push(chunk);
      done();
    },
  });
  return { connection: connection as unknown as Socket, written };
}

describe("message credit over a recorded conversation", () => {
  for (const [name, recorded] of Object.entries(replay as Record<string, Recorded>)) {
    it(`returns credit for ${name} exactly as recorded`, () => {
      const { connection, written } = connectionStub();
      withMessageCredit(connection).resume();
      const messages = Buffer.concat(
        recorded.messageBytes.map((bytes) => {
          const message = Buffer.alloc(5 + bytes);
          message.writeUInt32BE(bytes, 1);
          return message;
        }),
      );
      let at = 0;
      for (const arrival of recorded.arrivals) {
        if (typeof arrival === "number") {
          connection.emit(
            "data",
            Buffer.concat([header(arrival, 0, 0, 1), messages.subarray(at, at + arrival)]),
          );
          at += arrival;
        } else {
          connection.emit("data", Buffer.concat([header(8, 6, 1, 0), PROBE]));
        }
      }
      const sent = framesIn(Buffer.concat(written));
      const increments = (stream: number): number[] =>
        sent
          .filter((frame) => frame.type === 8 && frame.stream === stream)
          .map((frame) => frame.payload.readUInt32BE(0));
      expect(increments(0)).toEqual(recorded.connectionIncrements);
      expect(increments(1)).toEqual(recorded.streamIncrements);
      const probes = sent.filter((frame) => frame.type === 6);
      expect(probes).toHaveLength(recorded.probes);
      expect(probes.every((frame) => frame.payload.equals(PROBE))).toBe(true);
    });
  }

  it("keeps the session's own settings values and window updates off the wire", () => {
    const { connection, written } = connectionStub();
    const session = withMessageCredit(connection);
    const settings = Buffer.concat([header(6, 4, 0, 0), Buffer.from("00047fffffff", "hex")]);
    const update = Buffer.concat([header(4, 8, 0, 0), Buffer.from("7fff0000", "hex")]);
    const headers = Buffer.concat([header(3, 1, 4, 1), Buffer.from("828486", "hex")]);
    session.write(Buffer.concat([Buffer.alloc(24, 0x50), settings, update, headers]));
    const wire = Buffer.concat(written);
    expect(wire.subarray(0, 24)).toEqual(Buffer.alloc(24, 0x50));
    expect(framesIn(wire.subarray(24)).map((frame) => [frame.type, frame.payload.length])).toEqual([
      [4, 0],
      [1, 3],
    ]);
  });
});

describe("a session dialed with message credit", () => {
  let server: http2.Http2Server | null = null;
  afterEach(() => {
    server?.close();
    server = null;
  });

  it("receives a message several windows long without the peer stalling", async () => {
    const body = Buffer.alloc(5 + 400_000, 7);
    body.writeUInt8(0, 0);
    body.writeUInt32BE(400_000, 1);
    server = http2.createServer();
    server.on("stream", (stream: http2.ServerHttp2Stream) => {
      stream.respond({ ":status": 200 });
      stream.end(body);
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const session = await connectHttp2(`http://127.0.0.1:${port}`, { messageCredit: true });
    const request = session.request({ ":method": "POST", ":path": "/call" });
    request.end();
    let received = 0;
    for await (const chunk of request) received += (chunk as Buffer).length;
    session.close();
    expect(received).toBe(body.length);
  });
});
