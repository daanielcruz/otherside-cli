import { connect, createServer, type Server, type Socket } from "node:net";

/** Every field of a TLS ClientHello, read from the bytes a client sent. */
export interface ClientHello {
  recordVersion: number;
  legacyVersion: number;
  sessionIdLength: number;
  cipherSuites: number[];
  compressionMethods: number[];
  extensions: number[];
  serverName: string | null;
  alpn: string[];
  supportedGroups: number[];
  pointFormats: number[];
  signatureAlgorithms: number[];
  signatureAlgorithmsCert: number[];
  supportedVersions: number[];
  keyShares: { group: number; length: number }[];
  pskModes: number[];
  /** Hex of each extension body, by extension type. */
  extensionData: Record<number, string>;
}

const RECORD_HEADER = 5;
const HANDSHAKE_CLIENT_HELLO = 1;

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  u8(): number {
    return this.bytes.readUInt8(this.take(1));
  }
  u16(): number {
    return this.bytes.readUInt16BE(this.take(2));
  }
  u24(): number {
    const at = this.take(3);
    return (this.bytes.readUInt8(at) << 16) | this.bytes.readUInt16BE(at + 1);
  }
  bytesOf(length: number): Buffer {
    const at = this.take(length);
    return this.bytes.subarray(at, at + length);
  }
  get done(): boolean {
    return this.offset >= this.bytes.length;
  }
  private take(length: number): number {
    const at = this.offset;
    if (at + length > this.bytes.length) throw new Error("ClientHello truncated");
    this.offset += length;
    return at;
  }
}

function u16List(bytes: Buffer): number[] {
  const values: number[] = [];
  for (let at = 0; at + 1 < bytes.length; at += 2) values.push(bytes.readUInt16BE(at));
  return values;
}

/** The length of the first TLS record, once enough bytes have arrived to know it. */
export function firstRecordLength(bytes: Buffer): number | null {
  return bytes.length < RECORD_HEADER ? null : RECORD_HEADER + bytes.readUInt16BE(3);
}

export function parseClientHello(record: Buffer): ClientHello {
  const outer = new Reader(record);
  if (outer.u8() !== 0x16) throw new Error("not a handshake record");
  const recordVersion = outer.u16();
  const fragment = new Reader(outer.bytesOf(outer.u16()));
  if (fragment.u8() !== HANDSHAKE_CLIENT_HELLO) throw new Error("not a ClientHello");
  const body = new Reader(fragment.bytesOf(fragment.u24()));
  const legacyVersion = body.u16();
  body.bytesOf(32);
  const sessionIdLength = body.bytesOf(body.u8()).length;
  const cipherSuites = u16List(body.bytesOf(body.u16()));
  const compressionMethods = [...body.bytesOf(body.u8())];
  const hello: ClientHello = {
    recordVersion,
    legacyVersion,
    sessionIdLength,
    cipherSuites,
    compressionMethods,
    extensions: [],
    serverName: null,
    alpn: [],
    supportedGroups: [],
    pointFormats: [],
    signatureAlgorithms: [],
    signatureAlgorithmsCert: [],
    supportedVersions: [],
    keyShares: [],
    pskModes: [],
    extensionData: {},
  };
  const extensions = new Reader(body.bytesOf(body.u16()));
  while (!extensions.done) {
    const type = extensions.u16();
    const data = extensions.bytesOf(extensions.u16());
    hello.extensions.push(type);
    hello.extensionData[type] = data.toString("hex");
    readExtension(hello, type, new Reader(data));
  }
  return hello;
}

function readExtension(hello: ClientHello, type: number, data: Reader): void {
  switch (type) {
    case 0: {
      const list = new Reader(data.bytesOf(data.u16()));
      list.u8();
      hello.serverName = list.bytesOf(list.u16()).toString("latin1");
      return;
    }
    case 10:
      hello.supportedGroups = u16List(data.bytesOf(data.u16()));
      return;
    case 11:
      hello.pointFormats = [...data.bytesOf(data.u8())];
      return;
    case 13:
      hello.signatureAlgorithms = u16List(data.bytesOf(data.u16()));
      return;
    case 50:
      hello.signatureAlgorithmsCert = u16List(data.bytesOf(data.u16()));
      return;
    case 16: {
      const list = new Reader(data.bytesOf(data.u16()));
      while (!list.done) hello.alpn.push(list.bytesOf(list.u8()).toString("latin1"));
      return;
    }
    case 43:
      hello.supportedVersions = u16List(data.bytesOf(data.u8()));
      return;
    case 45:
      hello.pskModes = [...data.bytesOf(data.u8())];
      return;
    case 51: {
      const list = new Reader(data.bytesOf(data.u16()));
      while (!list.done) {
        const group = list.u16();
        hello.keyShares.push({ group, length: list.bytesOf(list.u16()).length });
      }
      return;
    }
  }
}

/**
 * A TCP listener in front of a TLS server: it reads each connection's first
 * record, keeps the ClientHello, then forwards both directions unchanged so
 * the handshake and the request complete against the server behind it.
 */
export interface HelloTap {
  port: number;
  hellos: ClientHello[];
  close(): Promise<void>;
}

export async function startHelloTap(originPort: number): Promise<HelloTap> {
  const hellos: ClientHello[] = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  };
  const server: Server = createServer((client) => {
    track(client);
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const length = firstRecordLength(buffered);
      if (length === null || buffered.length < length) return;
      client.off("data", onData);
      client.pause();
      hellos.push(parseClientHello(buffered.subarray(0, length)));
      const origin = connect({ host: "127.0.0.1", port: originPort }, () => {
        origin.write(buffered);
        client.pipe(origin);
        origin.pipe(client);
        client.resume();
      });
      track(origin);
      client.once("close", () => origin.destroy());
      origin.once("close", () => client.destroy());
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("hello tap has no TCP port");
  return {
    port: address.port,
    hellos,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
