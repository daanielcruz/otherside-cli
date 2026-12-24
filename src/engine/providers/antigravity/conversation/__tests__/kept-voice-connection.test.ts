import { afterEach, describe, expect, it } from "bun:test";
import http2 from "node:http2";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import { GRPC_LIBRARY_AGENT, userAgent } from "@/engine/providers/antigravity/fingerprint.ts";
import { grpcFrame, readGrpcFrames } from "@/engine/providers/antigravity/voice-protobuf.ts";
import { isolateTransportFixtures } from "@/engine/transport/__tests__/http1-fixture.ts";
import { type H2Origin, startH2Origin } from "@/engine/transport/__tests__/http2-fixture.ts";
import { ManualClock } from "@/engine/transport/__tests__/manual-clock.ts";
import { KeptHttp2Connection } from "@/engine/transport/http2-kept-connection.ts";
import { type GrpcStreamTarget, openGrpcStream, type StreamEnd } from "../stream.ts";
import { signInName, VOICE_KEEPALIVE } from "../voice-connection.ts";
import { VOICE_STREAM_PATH } from "../wire.ts";

isolateTransportFixtures();

const SIGN_IN = signInName({ refreshToken: "refresh-placeholder" });

/** Answers every gRPC message with the same bytes and closes with OK once the client is done. */
function echo(stream: http2.ServerHttp2Stream): void {
  stream.on("error", () => {});
  stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
  let pending: Buffer = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    const read = readGrpcFrames(Buffer.concat([pending, chunk]));
    pending = read.rest;
    for (const message of read.messages) stream.write(grpcFrame(message));
  });
  stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
  stream.on("end", () => stream.end());
}

/**
 * A TCP hop in front of an origin. Armed, it cuts a connection the moment the client next
 * writes on it, so the client learns the connection is gone only after it has used it.
 */
class CuttingHop {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private armed = false;
  connections = 0;

  constructor(originPort: number) {
    this.server = createServer((client) => {
      this.connections += 1;
      const origin = connect({ host: "127.0.0.1", port: originPort });
      for (const socket of [client, origin]) {
        socket.on("error", () => {});
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
      }
      client.on("data", (chunk: Buffer) => {
        if (!this.armed) {
          origin.write(chunk);
          return;
        }
        this.armed = false;
        client.destroy();
        origin.destroy();
      });
      origin.pipe(client);
      client.once("close", () => origin.destroy());
      origin.once("close", () => client.destroy());
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  cutOnNextWrite(): void {
    this.armed = true;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const VOICE_AGENT = `${userAgent()} ${GRPC_LIBRARY_AGENT}`;

function voiceTarget(origin: string, connection: KeptHttp2Connection): GrpcStreamTarget {
  return {
    origin,
    path: VOICE_STREAM_PATH,
    accessToken: "fixture-token",
    agent: "product",
    connection: { kind: "kept", connection, signIn: SIGN_IN },
  };
}

/** One conversation's stream: what it sends, what comes back, and how it ended. */
async function converse(
  target: GrpcStreamTarget,
  messages: string[],
): Promise<{ received: string[]; end: StreamEnd }> {
  const received: string[] = [];
  const end = await new Promise<StreamEnd>((resolve) => {
    const stream = openGrpcStream(target, {
      onMessage: (message) => received.push(message.toString()),
      onEnd: resolve,
    });
    for (const message of messages) stream.send(Buffer.from(message));
    stream.halfClose();
  });
  return { received, end };
}

const OK: StreamEnd = { kind: "status", code: 0, message: "" };

describe("the voice stream's kept connection", () => {
  it("carries two conversations on one relayed connection, each with the voice stream's user agent", async () => {
    const h2: H2Origin = await startH2Origin(({ stream }) => echo(stream));
    cleanups.push(() => h2.close());
    const connection = new KeptHttp2Connection(VOICE_KEEPALIVE, new ManualClock(), {
      messageCredit: true,
    });
    cleanups.push(() => connection.close());

    const first = await converse(voiceTarget(h2.origin, connection), ["setup one", "silence"]);
    const second = await converse(voiceTarget(h2.origin, connection), ["setup two"]);

    expect(first).toEqual({ received: ["setup one", "silence"], end: OK });
    expect(second).toEqual({ received: ["setup two"], end: OK });
    expect(h2.tap.hellos).toHaveLength(1);
    expect(h2.requests.map(({ headers }) => headers["user-agent"])).toEqual([
      VOICE_AGENT,
      VOICE_AGENT,
    ]);
    expect(VOICE_AGENT).toEndWith(") grpc-go/1.86.0-dev");
  });

  it("opens the next conversation on a new connection when the kept one died unseen, sending it all again", async () => {
    const server = http2.createServer();
    const sessions: http2.ServerHttp2Session[] = [];
    server.on("session", (session) => {
      sessions.push(session);
      session.on("error", () => {});
    });
    server.on("stream", (stream: http2.ServerHttp2Stream) => echo(stream));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const hop = new CuttingHop((server.address() as AddressInfo).port);
    const origin = `http://127.0.0.1:${await hop.listen()}`;
    cleanups.push(() => hop.close());
    const connection = new KeptHttp2Connection(VOICE_KEEPALIVE, new ManualClock(), {
      messageCredit: true,
    });
    cleanups.push(() => connection.close());

    const first = await converse(voiceTarget(origin, connection), ["setup one"]);
    await Bun.sleep(20);
    hop.cutOnNextWrite();
    const second = await converse(voiceTarget(origin, connection), ["setup two", "silence"]);

    expect(first).toEqual({ received: ["setup one"], end: OK });
    expect(second).toEqual({ received: ["setup two", "silence"], end: OK });
    expect(hop.connections).toBe(2);
  });

  it("opens the next conversation on a new connection when the server's GOAWAY arrives as it opens", async () => {
    const server = http2.createServer();
    const sessions: http2.ServerHttp2Session[] = [];
    server.on("session", (session) => {
      sessions.push(session);
      session.on("error", () => {});
    });
    server.on("stream", (stream: http2.ServerHttp2Stream) => echo(stream));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const connection = new KeptHttp2Connection(VOICE_KEEPALIVE, new ManualClock(), {
      messageCredit: true,
    });
    cleanups.push(() => connection.close());

    const first = await converse(voiceTarget(origin, connection), ["setup one"]);
    sessions[0]?.goaway(http2.constants.NGHTTP2_NO_ERROR, 0);
    const second = await converse(voiceTarget(origin, connection), ["setup two", "silence"]);

    expect(first).toEqual({ received: ["setup one"], end: OK });
    expect(second).toEqual({ received: ["setup two", "silence"], end: OK });
    expect(sessions).toHaveLength(2);
  });

  it("names a sign-in without carrying its credential, alike across refreshed access tokens", () => {
    const name = signInName({ refreshToken: "refresh-placeholder" });

    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect(name).not.toContain("refresh-placeholder");
    expect(signInName({ refreshToken: "refresh-placeholder" })).toBe(name);
    expect(signInName({ refreshToken: "another-refresh" })).not.toBe(name);
  });
});
