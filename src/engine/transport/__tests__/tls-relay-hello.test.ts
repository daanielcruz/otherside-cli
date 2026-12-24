import { afterEach, describe, expect, test } from "bun:test";
import * as tls from "node:tls";
import { collectText, sendSizedRequest } from "@/engine/transport/http1-socket.ts";
import { type HelloTap, startHelloTap } from "./client-hello.ts";
import { FIXTURE_TLS, useFixtureRelay } from "./http1-fixture.ts";

useFixtureRelay();

// The Cloud Code ClientHello, field by field.
const CIPHER_SUITES = [
  0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca9, 0xcca8, 0xc009, 0xc013, 0xc00a, 0xc014, 0x1301, 0x1302,
  0x1303,
];
const EXTENSIONS = [0, 11, 65281, 23, 18, 5, 10, 13, 50, 16, 43, 51];
const SUPPORTED_GROUPS = [0x11ec, 0x11eb, 0x11ed, 0x001d, 0x0017, 0x0018, 0x0019];
const ML_DSA = [0x0904, 0x0905, 0x0906];
const CLASSIC_SIGNATURES = [
  0x0804, 0x0403, 0x0807, 0x0805, 0x0806, 0x0401, 0x0501, 0x0601, 0x0503, 0x0603,
];
const SIGNATURE_ALGORITHMS = [...ML_DSA, ...CLASSIC_SIGNATURES];
const SIGNATURE_ALGORITHMS_CERT = [...SIGNATURE_ALGORITHMS, 0x0201, 0x0203];
const TLS_1_0 = 0x0301;
const TLS_1_2 = 0x0303;
const TLS_1_3 = 0x0304;
const X25519_MLKEM768 = 0x11ec;
const X25519 = 0x001d;
const SESSION_TICKET = 35;
const PRE_SHARED_KEY = 41;
const PSK_KEY_EXCHANGE_MODES = 45;
const PADDING = 21;

let origin: tls.Server | undefined;
let tap: HelloTap | undefined;

afterEach(async () => {
  await tap?.close();
  await new Promise<void>((resolve) => (origin ? origin.close(() => resolve()) : resolve()));
  origin = undefined;
  tap = undefined;
});

async function startOrigin(): Promise<number> {
  origin = tls.createServer({ ...FIXTURE_TLS, ALPNProtocols: ["http/1.1"] }, (socket) => {
    socket.on("error", () => {});
    socket.on("data", () => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    });
  });
  await new Promise<void>((resolve) => origin?.listen(0, "127.0.0.1", resolve));
  const address = origin.address();
  if (!address || typeof address === "string") throw new Error("origin has no TCP port");
  return address.port;
}

async function requestThroughTap(port: number): Promise<void> {
  const response = await sendSizedRequest(
    {
      url: new URL(`https://localhost:${port}/v1internal:loadCodeAssist`),
      headerLines: ["User-Agent: fixture", "Authorization: Bearer fixture"],
      payload: Buffer.from("{}"),
      poolPartition: "hello",
    },
    1,
  );
  expect(await collectText(response.body)).toBe("ok");
}

describe("TLS relay ClientHello", () => {
  test("offers the Cloud Code hello on every connection, with no resumption", async () => {
    tap = await startHelloTap(await startOrigin());
    await requestThroughTap(tap.port);
    await requestThroughTap(tap.port);

    expect(tap.hellos).toHaveLength(2);
    for (const hello of tap.hellos) {
      expect(hello.recordVersion).toBe(TLS_1_0);
      expect(hello.legacyVersion).toBe(TLS_1_2);
      expect(hello.sessionIdLength).toBe(32);
      expect(hello.cipherSuites).toEqual(CIPHER_SUITES);
      expect(hello.compressionMethods).toEqual([0]);
      expect(hello.extensions).toEqual(EXTENSIONS);
      expect(hello.serverName).toBe("localhost");
      expect(hello.alpn).toEqual(["http/1.1"]);
      expect(hello.supportedVersions).toEqual([TLS_1_3, TLS_1_2]);
      expect(hello.supportedGroups).toEqual(SUPPORTED_GROUPS);
      expect(hello.pointFormats).toEqual([0]);
      expect(hello.signatureAlgorithms).toEqual(SIGNATURE_ALGORITHMS);
      expect(hello.signatureAlgorithmsCert).toEqual(SIGNATURE_ALGORITHMS_CERT);
      expect(hello.keyShares).toEqual([
        { group: X25519_MLKEM768, length: 1216 },
        { group: X25519, length: 32 },
      ]);
      expect(hello.extensionData[5]).toBe("0100000000");
      for (const empty of [18, 23]) expect(hello.extensionData[empty]).toBe("");
      expect(hello.extensionData[65281]).toBe("00");
      for (const absent of [SESSION_TICKET, PRE_SHARED_KEY, PSK_KEY_EXCHANGE_MODES, PADDING]) {
        expect(hello.extensions).not.toContain(absent);
      }
    }
  });

  test("an IP literal target is sent without a server name", async () => {
    tap = await startHelloTap(await startOrigin());
    await expect(
      sendSizedRequest(
        {
          url: new URL(`https://127.0.0.1:${tap.port}/`),
          headerLines: [],
          payload: Buffer.alloc(0),
        },
        0,
      ),
    ).resolves.toBeDefined();
    expect(tap.hellos[0]?.serverName).toBeNull();
    expect(tap.hellos[0]?.extensions).toEqual(EXTENSIONS.filter((type) => type !== 0));
  });
});
