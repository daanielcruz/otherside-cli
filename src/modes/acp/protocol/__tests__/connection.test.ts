import { describe, expect, test } from "bun:test";
import { Readable, Writable } from "node:stream";
import { ProtocolConnection } from "@/modes/acp/protocol/connection.ts";
import type { ProtocolHandler, ProtocolObject } from "@/modes/acp/protocol/types.ts";

function capture(): { connection: ProtocolConnection; frames: () => ProtocolObject[] } {
  const chunks: string[] = [];
  const output = new Writable({
    write: (chunk, _encoding, callback) => {
      chunks.push(String(chunk));
      callback();
    },
  });
  return {
    connection: new ProtocolConnection(output),
    frames: () =>
      chunks
        .join("")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

const echo: ProtocolHandler = {
  request: async (_method, params) => ({ result: params }),
  notification: () => {},
};

describe("ACP protocol framing", () => {
  test("preserves fragmented UTF-8, multiple frames and a final unterminated line", async () => {
    const { connection, frames } = capture();
    const input = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id: "first", method: "echo", params: { text: "café" } })}\r\n${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "echo", params: { text: "last" } })}`,
    );
    const fragments = [...input].map((byte) => Buffer.from([byte]));
    await connection.listen(Readable.from(fragments), echo);
    await connection.drain();
    expect(frames()).toEqual([
      { jsonrpc: "2.0", id: "first", result: { text: "café" } },
      { jsonrpc: "2.0", id: 0, result: { text: "last" } },
    ]);
  });
  test("writes an acknowledgement before starting detached work", async () => {
    const { connection, frames } = capture();
    let acknowledged = false;
    await connection.listen(
      Readable.from([Buffer.from('{"jsonrpc":"2.0","id":1,"method":"prompt","params":{}}\n')]),
      {
        request: async () => ({
          result: {},
          afterResponse: () => {
            acknowledged = frames().length === 1;
          },
        }),
        notification: () => {},
      },
    );
    await connection.drain();
    expect(acknowledged).toBe(true);
  });
  test("reports invalid JSON-RPC envelopes instead of leaving requests unanswered", async () => {
    const { connection, frames } = capture();
    await connection.listen(
      Readable.from([
        Buffer.from('[1]\n{"jsonrpc":"2.0","id":1}\n{"jsonrpc":"2.0","id":2,"method":3}\n'),
      ]),
      echo,
    );
    await connection.drain();
    expect(frames()).toEqual([
      expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32600 }) }),
      expect.objectContaining({ id: 1, error: expect.objectContaining({ code: -32600 }) }),
      expect.objectContaining({ id: 2, error: expect.objectContaining({ code: -32600 }) }),
    ]);
  });
  test("rejects pending permission requests on cancellation and ignores a late answer", async () => {
    const { connection, frames } = capture();
    const controller = new AbortController();
    const request = connection.request("session/request_permission", {}, controller.signal);
    const rejected = request.catch((error: unknown) => error);
    await connection.drain();
    const id = frames()[0]?.id;
    controller.abort();
    expect(await rejected).toMatchObject({ message: "Request cancelled" });
    await connection.listen(
      Readable.from([
        Buffer.from(
          `${JSON.stringify({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } })}\n`,
        ),
      ]),
      echo,
    );
    await connection.drain();
    expect(frames()).toHaveLength(1);
  });
  test("rejects pending requests when the client disconnects", async () => {
    const { connection } = capture();
    const request = connection.request(
      "session/request_permission",
      {},
      new AbortController().signal,
    );
    const rejected = request.catch((error: unknown) => error);
    connection.disconnect();
    expect(await rejected).toMatchObject({ message: "Connection closed" });
    await expect(connection.notify("session/update", {})).rejects.toThrow("Connection closed");
  });
});
