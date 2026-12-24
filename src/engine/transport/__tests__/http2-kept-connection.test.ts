import { afterEach, describe, expect, it } from "bun:test";
import http2 from "node:http2";
import { type AddressInfo, connect, createServer, type Server, type Socket } from "node:net";
import type { KeepalivePolicy } from "../http2-keepalive.ts";
import { KeptHttp2Connection } from "../http2-kept-connection.ts";
import { isolateTransportFixtures } from "./http1-fixture.ts";
import { type H2Origin, startH2Origin } from "./http2-fixture.ts";
import { ManualClock } from "./manual-clock.ts";

isolateTransportFixtures();

const POLICY: KeepalivePolicy = {
  pingAfterSilenceMilliseconds: 30_000,
  pingTimeoutMilliseconds: 10_000,
  idleCloseMilliseconds: 300_000,
};
const SIGN_IN = "sign-in-placeholder";
const HEADERS = { ":method": "POST", ":path": "/call" };

/** A plain HTTP/2 server that answers every stream and records what each session sees. */
class PlainOrigin {
  readonly sessions: http2.ServerHttp2Session[] = [];
  readonly pings: number[] = [];
  readonly streams: http2.ServerHttp2Stream[] = [];
  private readonly server = http2.createServer();

  constructor() {
    this.server.on("session", (session) => {
      const index = this.sessions.push(session) - 1;
      session.on("error", () => {});
      session.on("ping", () => this.pings.push(index));
    });
    this.server.on("stream", (stream: http2.ServerHttp2Stream) => {
      stream.on("error", () => {});
      this.streams.push(stream);
      stream.respond({ ":status": 200 });
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    for (const session of this.sessions) session.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** A TCP hop in front of an origin that can stop passing the origin's bytes back. */
class FreezingHop {
  private readonly server: Server;
  private readonly links: Array<{ client: Socket; origin: Socket }> = [];

  constructor(originPort: number) {
    this.server = createServer((client) => {
      const origin = connect({ host: "127.0.0.1", port: originPort });
      for (const socket of [client, origin]) socket.on("error", () => {});
      client.pipe(origin);
      origin.pipe(client);
      client.once("close", () => origin.destroy());
      origin.once("close", () => client.destroy());
      this.links.push({ client, origin });
    });
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return (this.server.address() as AddressInfo).port;
  }

  get connections(): number {
    return this.links.length;
  }

  /** The origin's bytes stop reaching the client; the connection itself stays up. */
  freeze(): void {
    for (const { client, origin } of this.links) {
      origin.unpipe(client);
      origin.on("data", () => {});
    }
  }

  async close(): Promise<void> {
    for (const { client, origin } of this.links) {
      client.destroy();
      origin.destroy();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function plainOrigin(): Promise<{ origin: PlainOrigin; url: string }> {
  const origin = new PlainOrigin();
  const port = await origin.listen();
  cleanups.push(() => origin.close());
  return { origin, url: `http://127.0.0.1:${port}` };
}

function kept(clock = new ManualClock()): { connection: KeptHttp2Connection; clock: ManualClock } {
  const connection = new KeptHttp2Connection(POLICY, clock);
  cleanups.push(() => connection.close());
  return { connection, clock };
}

function closed(stream: http2.ClientHttp2Stream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.closed) resolve();
    else stream.once("close", () => resolve());
  });
}

/** Opens a call; a stream the fixture tears down at the end of a test fails quietly. */
async function call(connection: KeptHttp2Connection, url: string, signIn = SIGN_IN) {
  const opened = await connection.request(url, signIn, { headers: HEADERS });
  opened.stream.on("error", () => {});
  return opened;
}

/** This side ends the call and reads what is left, until the stream is closed. */
function finished(stream: http2.ClientHttp2Stream): Promise<void> {
  stream.end();
  stream.resume();
  return closed(stream);
}

async function answered(stream: http2.ClientHttp2Stream): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.once("response", () => resolve());
    stream.once("error", reject);
  });
}

describe("one HTTP/2 connection kept between calls", () => {
  it("carries two calls one after the other over a single relayed handshake", async () => {
    const h2: H2Origin = await startH2Origin(({ stream }) => {
      stream.respond({ ":status": 200 });
      stream.end();
    });
    cleanups.push(() => h2.close());
    const { connection } = kept();

    const first = await call(connection, h2.origin);
    await finished(first.stream);
    const second = await call(connection, h2.origin);
    await finished(second.stream);

    expect([first.reused, second.reused]).toEqual([false, true]);
    expect(h2.tap.hellos).toHaveLength(1);
    expect(h2.protocols).toEqual(["h2"]);
    expect(h2.requests).toHaveLength(2);
  });

  it("pings the server once a call has been silent for 30 s", async () => {
    const { origin, url } = await plainOrigin();
    const { connection, clock } = kept();

    const opened = await call(connection, url);
    await answered(opened.stream);
    clock.advance(29_999);
    await Bun.sleep(30);
    expect(origin.pings).toEqual([]);
    clock.advance(1);
    await Bun.sleep(30);

    expect(origin.pings).toEqual([0]);
  });

  it("dials anew for the next call once the server has sent GOAWAY", async () => {
    const { origin, url } = await plainOrigin();
    const { connection } = kept();

    const first = await call(connection, url);
    await answered(first.stream);
    origin.sessions[0]?.goaway(http2.constants.NGHTTP2_NO_ERROR);
    await Bun.sleep(30);
    const second = await call(connection, url);
    await answered(second.stream);

    expect(second.reused).toBe(false);
    expect(origin.sessions).toHaveLength(2);
  });

  it("gives up a connection that leaves a ping unanswered for 10 s, and dials anew for the next call", async () => {
    const { origin, url } = await plainOrigin();
    const hop = new FreezingHop(Number(new URL(url).port));
    const hopPort = await hop.listen();
    cleanups.push(() => hop.close());
    const throughHop = `http://127.0.0.1:${hopPort}`;
    const { connection, clock } = kept();

    const first = await call(connection, throughHop);
    await answered(first.stream);
    hop.freeze();
    clock.advance(30_000);
    await Bun.sleep(30);
    expect(origin.pings).toEqual([0]);
    clock.advance(10_000);
    await closed(first.stream);

    const second = await call(connection, throughHop);
    await answered(second.stream);
    expect(second.reused).toBe(false);
    expect(hop.connections).toBe(2);
  });

  it("closes the connection after 5 minutes without a call", async () => {
    const { origin, url } = await plainOrigin();
    const { connection, clock } = kept();

    const opened = await call(connection, url);
    await answered(opened.stream);
    origin.streams[0]?.end();
    await finished(opened.stream);
    const serverSession = origin.sessions[0];
    const serverClosed = new Promise<void>((resolve) => serverSession?.once("close", resolve));
    clock.advance(300_000);
    await serverClosed;

    const next = await call(connection, url);
    expect(next.reused).toBe(false);
  });

  it("dials anew for another sign-in and lets the previous connection go", async () => {
    const { origin, url } = await plainOrigin();
    const { connection } = kept();

    const first = await call(connection, url);
    await answered(first.stream);
    origin.streams[0]?.end();
    await finished(first.stream);
    const previous = origin.sessions[0];
    const previousClosed = new Promise<void>((resolve) => previous?.once("close", resolve));
    const other = await call(connection, url, "another-sign-in");
    await answered(other.stream);
    await previousClosed;

    expect(other.reused).toBe(false);
    expect(origin.sessions).toHaveLength(2);
  });
});
