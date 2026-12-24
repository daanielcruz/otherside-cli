import { afterEach, describe, expect, test } from "bun:test";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { postOverHttp2 } from "../realtime-screen/session-post.ts";
import { sessionCreateBody, sessionCreateHeaders } from "../realtime-screen/signalling.ts";

interface Received {
  rawHeaders: string[];
  body: string;
}

const servers: http2.Http2Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function serve(reply: (stream: http2.ServerHttp2Stream) => void) {
  const received = Promise.withResolvers<Received>();
  const server = http2.createServer();
  servers.push(server);
  server.on("stream", (stream: http2.ServerHttp2Stream, _headers, _flags, rawHeaders: string[]) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      received.resolve({ rawHeaders, body: Buffer.concat(chunks).toString("utf8") });
      reply(stream);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: new URL(`http://127.0.0.1:${port}/realtime/sd`), received: received.promise };
}

function names(rawHeaders: string[]): string[] {
  return rawHeaders.filter((_, index) => index % 2 === 0);
}

const identity = { accessToken: "fixture-token", accountId: "fixture-account" };

describe("session create over HTTP/2", () => {
  test("the header frame carries exactly the session headers, lowercase, in order", async () => {
    const { url, received } = await serve((stream) => {
      stream.respond({ ":status": 201, "content-type": "application/json" });
      stream.end("{}");
    });
    const body = sessionCreateBody("v=0\r\n", { width: 720, height: 508 });
    const response = await postOverHttp2(
      url,
      sessionCreateHeaders(identity, body),
      body,
      AbortSignal.timeout(5_000),
    );
    const sent = await received;
    expect(response).toEqual({ status: 201, text: "{}" });
    expect(names(sent.rawHeaders)).toEqual([
      ":method",
      ":scheme",
      ":path",
      ":authority",
      "content-type",
      "accept",
      "authorization",
      "oai-client-version",
      "priority",
      "accept-encoding",
      "accept-language",
      "content-length",
      "user-agent",
      "chatgpt-account-id",
    ]);
    expect(sent.rawHeaders.slice(1, 6).filter((_, index) => index % 2 === 0)).toEqual([
      "POST",
      "http",
      "/realtime/sd",
    ]);
    expect(sent.body).toBe(body);
  });

  test("a gzip response is decoded", async () => {
    const { url } = await serve((stream) => {
      stream.respond({ ":status": 201, "content-encoding": "gzip" });
      stream.end(gzipSync('{"ok":1}'));
    });
    const response = await postOverHttp2(url, [], "{}", AbortSignal.timeout(5_000));
    expect(response.text).toBe('{"ok":1}');
  });

  test("a brotli response is decoded", async () => {
    const { url } = await serve((stream) => {
      stream.respond({ ":status": 403, "content-encoding": "br" });
      stream.end(brotliCompressSync('{"detail":"no"}'));
    });
    const response = await postOverHttp2(url, [], "{}", AbortSignal.timeout(5_000));
    expect(response).toEqual({ status: 403, text: '{"detail":"no"}' });
  });
});
