import { crc32 } from "node:zlib";

const encoder = new TextEncoder();

function stringHeader(name: string, value: string): Uint8Array {
  const nameBytes = encoder.encode(name);
  const valueBytes = encoder.encode(value);
  const out = new Uint8Array(1 + nameBytes.length + 1 + 2 + valueBytes.length);
  const view = new DataView(out.buffer);
  out[0] = nameBytes.length;
  out.set(nameBytes, 1);
  out[1 + nameBytes.length] = 7;
  view.setUint16(2 + nameBytes.length, valueBytes.length);
  out.set(valueBytes, 4 + nameBytes.length);
  return out;
}

export function eventStreamFrame(headers: Record<string, string>, payload: string): Uint8Array {
  const headerBytes = Buffer.concat(
    Object.entries(headers).map(([name, value]) => stringHeader(name, value)),
  );
  const payloadBytes = encoder.encode(payload);
  const total = 12 + headerBytes.length + payloadBytes.length + 4;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headerBytes.length);
  view.setUint32(8, crc32(out.subarray(0, 8)));
  out.set(headerBytes, 12);
  out.set(payloadBytes, 12 + headerBytes.length);
  view.setUint32(total - 4, crc32(out.subarray(0, total - 4)));
  return out;
}

/** One Messages stream event as Bedrock frames it, padding field included. */
export function chunkFrame(event: Record<string, unknown>): Uint8Array {
  return eventStreamFrame(
    { ":event-type": "chunk", ":content-type": "application/json", ":message-type": "event" },
    JSON.stringify({
      bytes: Buffer.from(JSON.stringify(event)).toString("base64"),
      p: "abcdefghij",
    }),
  );
}

export function exceptionFrame(exceptionType: string, message: string): Uint8Array {
  return eventStreamFrame(
    {
      ":exception-type": exceptionType,
      ":content-type": "application/json",
      ":message-type": "exception",
    },
    JSON.stringify({ message }),
  );
}

export function replyEvents(text: string): Record<string, unknown>[] {
  return [
    {
      type: "message_start",
      message: {
        id: "msg_bdrk_fixture01",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 11, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
    {
      type: "message_stop",
      "amazon-bedrock-invocationMetrics": { inputTokenCount: 11, outputTokenCount: 9 },
    },
  ];
}

export async function* chunked(
  bytes: Uint8Array,
  sizes: (index: number) => number,
): AsyncIterable<Uint8Array> {
  let offset = 0;
  let index = 0;
  while (offset < bytes.length) {
    const size = Math.max(1, sizes(index++));
    yield bytes.subarray(offset, offset + size);
    offset += size;
  }
}
