import { describe, expect, it } from "bun:test";
import {
  decodeEventStream,
  type EventStreamFrame,
  EventStreamFramingError,
} from "@/engine/providers/anthropic/bedrock/event-stream.ts";
import { chunked, chunkFrame, eventStreamFrame, exceptionFrame } from "./event-stream-fixture.ts";

async function decodeAll(chunks: AsyncIterable<Uint8Array>): Promise<EventStreamFrame[]> {
  const frames: EventStreamFrame[] = [];
  for await (const frame of decodeEventStream(chunks)) frames.push(frame);
  return frames;
}

function payloadText(frame: EventStreamFrame | undefined): string {
  return new TextDecoder().decode(frame?.payload);
}

const twoFrames = Buffer.concat([
  eventStreamFrame({ ":message-type": "event", ":event-type": "chunk" }, '{"bytes":"AA=="}'),
  eventStreamFrame({ ":message-type": "event", ":event-type": "chunk" }, '{"bytes":"AQ=="}'),
]);

describe("Bedrock event-stream decoder", () => {
  it("decodes whole frames with their string headers and payload", async () => {
    const frames = await decodeAll(chunked(twoFrames, () => twoFrames.length));
    expect(frames.map((frame) => frame.headers[":event-type"])).toEqual(["chunk", "chunk"]);
    expect(frames.map(payloadText)).toEqual(['{"bytes":"AA=="}', '{"bytes":"AQ=="}']);
  });

  it("decodes the same frames when the network splits them at every byte boundary", async () => {
    const whole = (await decodeAll(chunked(twoFrames, () => twoFrames.length))).map(payloadText);
    for (let split = 1; split < twoFrames.length; split++) {
      const parts = (async function* () {
        yield twoFrames.subarray(0, split);
        yield twoFrames.subarray(split);
      })();
      expect((await decodeAll(parts)).map(payloadText)).toEqual(whole);
    }
    expect((await decodeAll(chunked(twoFrames, () => 1))).map(payloadText)).toEqual(whole);
  });

  it("rejects a frame whose prelude checksum does not match", async () => {
    const damaged = Uint8Array.from(twoFrames);
    damaged[9] = (damaged[9] ?? 0) ^ 0xff;
    await expect(decodeAll(chunked(damaged, () => damaged.length))).rejects.toThrow(
      EventStreamFramingError,
    );
  });

  it("rejects a frame whose message checksum does not match", async () => {
    const damaged = Uint8Array.from(twoFrames);
    damaged[20] = (damaged[20] ?? 0) ^ 0xff;
    await expect(decodeAll(chunked(damaged, () => damaged.length))).rejects.toThrow(
      /message checksum/,
    );
  });

  it("rejects a stream that ends inside a frame", async () => {
    const cut = twoFrames.subarray(0, twoFrames.length - 3);
    await expect(decodeAll(chunked(cut, () => 7))).rejects.toThrow(/ended mid-frame/);
  });

  it("hands an exception frame through with its type for the caller to raise", async () => {
    const [frame] = await decodeAll(
      chunked(exceptionFrame("throttlingException", "Too many requests"), () => 5),
    );
    expect(frame?.headers[":message-type"]).toBe("exception");
    expect(frame?.headers[":exception-type"]).toBe("throttlingException");
    expect(JSON.parse(payloadText(frame))).toEqual({ message: "Too many requests" });
  });

  it("keeps the payload of a chunk that carries padding beside its bytes", async () => {
    const [frame] = await decodeAll(chunked(chunkFrame({ type: "ping" }), () => 64));
    const payload = JSON.parse(payloadText(frame));
    expect(Buffer.from(payload.bytes, "base64").toString()).toBe('{"type":"ping"}');
    expect(payload.p).toBe("abcdefghij");
  });
});
