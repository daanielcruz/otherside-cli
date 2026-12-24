import { afterEach, describe, expect, test } from "bun:test";
import type { ClientHttp2Session } from "node:http2";
import * as tls from "node:tls";
import { connectHttp2 } from "@/engine/transport/http2-session.ts";
import { type HelloTap, startHelloTap } from "./client-hello.ts";
import { FIXTURE_TLS, isolateTransportFixtures } from "./http1-fixture.ts";
import { type H2Origin, startH2Origin } from "./http2-fixture.ts";

isolateTransportFixtures();

// An HTTP/2 hello offers h2 alone and leaves out the CBC suites HTTP/2 forbids;
// every other field is the HTTP/1.1 hello's.
const HTTP2_CIPHER_SUITES = [
  0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0x1301, 0x1302, 0x1303,
];
const EXTENSIONS = [0, 11, 65281, 23, 18, 5, 10, 13, 50, 16, 43, 51];
const SUPPORTED_GROUPS = [0x11ec, 0x11eb, 0x11ed, 0x001d, 0x0017, 0x0018, 0x0019];

let h2: H2Origin | undefined;
let tap: HelloTap | undefined;
let plain: tls.Server | undefined;
let session: ClientHttp2Session | undefined;

afterEach(async () => {
  session?.destroy();
  await h2?.close();
  await tap?.close();
  await new Promise<void>((resolve) => (plain ? plain.close(() => resolve()) : resolve()));
  h2 = tap = plain = session = undefined;
});

function request(client: ClientHttp2Session, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stream = client.request({ ":method": "POST", ":path": path });
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => resolve(body));
    stream.on("error", reject);
    stream.end("ping");
  });
}

/** A TLS server that chooses no application protocol, as an HTTP/1.1-only server may. */
async function startPlainTls(): Promise<number> {
  plain = tls.createServer(FIXTURE_TLS, (socket) => socket.on("error", () => {}));
  plain.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => plain?.listen(0, "127.0.0.1", resolve));
  const address = plain.address();
  if (!address || typeof address === "string") throw new Error("plain TLS has no TCP port");
  return address.port;
}

describe("HTTP/2 over the TLS relay", () => {
  test("the handshake is the relay's, offering h2 alone, and HTTP/2 runs over it", async () => {
    h2 = await startH2Origin(({ stream, headers }) => {
      stream.respond({ ":status": 200 });
      stream.end(`${headers[":scheme"]} ${headers[":authority"]} ${headers[":path"]}`);
    });
    session = await connectHttp2(h2.origin);

    const port = new URL(h2.origin).port;
    expect(await request(session, "/first")).toBe(`https localhost:${port} /first`);
    expect(await request(session, "/second")).toBe(`https localhost:${port} /second`);
    expect(h2.protocols).toEqual(["h2"]);
    expect(h2.tap.hellos).toHaveLength(1);
    const hello = h2.tap.hellos[0];
    expect(hello?.alpn).toEqual(["h2"]);
    expect(hello?.cipherSuites).toEqual(HTTP2_CIPHER_SUITES);
    expect(hello?.extensions).toEqual(EXTENSIONS);
    expect(hello?.supportedGroups).toEqual(SUPPORTED_GROUPS);
    expect(hello?.serverName).toBe("localhost");
  });

  test("a server that does not choose h2 fails the connection", async () => {
    tap = await startHelloTap(await startPlainTls());

    await expect(connectHttp2(`https://localhost:${tap.port}`)).rejects.toThrow(
      "antigravity transport: the server did not accept h2",
    );
    expect(tap.hellos[0]?.alpn).toEqual(["h2"]);
  });

  test("cancelling stops the dial", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      connectHttp2("https://localhost:9", { signal: controller.signal }),
    ).rejects.toThrow();
  });
});
