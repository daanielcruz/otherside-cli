import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer as createProxy, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import type { Http1RequestInput } from "@/engine/transport/http1-socket.ts";
import { stopTlsRelay } from "@/engine/transport/tls-relay.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// Synthetic key pair used only by disposable loopback servers.
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIDGDCCAgCgAwIBAgIUbLjfhykovh4/Ldm9GQXQgWqWL5EwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTAyMjIzMjE1NFoYDzIxMjYw
OTI4MjMyMTU0WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDCvCPvh6fP1z0chy5PUcK5wcmRoxRfPy1HRbW24xDA
SMYNdkmivNRYhyKaQC0ndlPcplcr/TrNTLNuiwmTnMz5D8LCDzUhYnvy2NX6MJ5U
fQedi0vnQmb6lypOYRZ7mbWGW4Jlw9vZFLHyz65jxkC/EjveYiX38dlxUzRll5dd
3hQRgbrayKuWYYyq11B/m+xjIS44bxHigK1zGi3XpPu+2mHg+OZLxEOR0JRULRtM
eMcETMl+bFiDmkhGgVejV9yT48ojHU+Pny0Os8+YtoDhTtK2UIfdc7mg0Km131/K
kbp1qoJfhcg1WBstwcSEME574gRyom/UN1zpVWvqidFTAgMBAAGjYDBeMB0GA1Ud
DgQWBBTqe7liZBkvqf+7IZ6XZ//VWgVtkzAPBgNVHRMBAf8EBTADAQH/MCwGA1Ud
EQQlMCOCCWxvY2FsaG9zdIcEfwAAAYcQAAAAAAAAAAAAAAAAAAAAATANBgkqhkiG
9w0BAQsFAAOCAQEANZQNmzuQCeZxJBJYT1YLrh/yjwwq4gTtSJD9ywB2G+LLZ7rQ
bSQaI0JfXcPqr0JVlc3Pj8ZfEJ17J/oSg+m09+Waun0uXJantrJ5UFkKrUFLMNjL
EUMFlUxB6M7wFoaYUAlQ8IK1Z1wygbNRKmgvy/cObv/YXN6XwId1S0qes/6grFP8
3q+xQd1ETK6th9d0GOFt/jeV04/8dmakUU8Ac41R7/u9SbIVbTU5pIasW/NAH96N
kgbhXxQk3U28m0s2vWBSxVNNTELGHugR7h2r9EX8N/4GEQ213M8sqDMxZbDcbFfu
889JfgPiOqKgF1KRQd38zlkU2RnNcXbauNFbeg==
-----END CERTIFICATE-----`;
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDCvCPvh6fP1z0c
hy5PUcK5wcmRoxRfPy1HRbW24xDASMYNdkmivNRYhyKaQC0ndlPcplcr/TrNTLNu
iwmTnMz5D8LCDzUhYnvy2NX6MJ5UfQedi0vnQmb6lypOYRZ7mbWGW4Jlw9vZFLHy
z65jxkC/EjveYiX38dlxUzRll5dd3hQRgbrayKuWYYyq11B/m+xjIS44bxHigK1z
Gi3XpPu+2mHg+OZLxEOR0JRULRtMeMcETMl+bFiDmkhGgVejV9yT48ojHU+Pny0O
s8+YtoDhTtK2UIfdc7mg0Km131/Kkbp1qoJfhcg1WBstwcSEME574gRyom/UN1zp
VWvqidFTAgMBAAECggEACWowMJX16ooE9dqhRgt1Zyaz2JsyUnKK/V2k7e0nc6xx
CtiTsc8AUzFhXmTI6hYB8vKF12YcUC2rpSYKtfzIOihlaZ1zm6QXywNpwPlVxk7v
LdI8vrcKpIXncTenbx1c1dyZvtLLz8B84/jffQpqOfKnO1aycDzcnup/Z4P/OPX8
lf9oqhWEStFaAgOaI83DPXdEpdwTpM4+ISBpkecZh9NJzWV1CRaCHv/0pbgSef59
4yHbsm9EnnbHTCP8gscc0tFe8d3XEdKDX8UWv9044MYB7zCmLcIMqfwQ9MilrTat
JAbdye2CyqJVw0GwYh3Ffu0IYxWpFiBbJr+dM8vfCQKBgQDoarpnt7hfcXiMRuGl
XohQYnC4nsw8LW5zQu6NR7JIOJfx+fCmPOKTO/3Q6Orgyv5NCtT95ykSU7qoZUQ3
g3+e62E37uCj4JPjJpqEneqKeYDwgkL5UQDmqWMvLWwUlNxpORaTNtaA+AdOknoW
TUs0RnBWNTnoS5lakSJ80skDKQKBgQDWfpVW+a6Lip6vFLDHLDv2jkhOFLWo6nIY
oNYMj2i/plmTHUPsT2SkIm5nVq21/v8ckKgVk2MvGefN2+IjQQqmIdlS9mfSDGV7
Fo8hncNg7zn4kVMNKZO2znx4kM3osO7a+evQZH1J5N/6FkEf8xhboxS9nzUMijze
6Eam6M4cGwKBgQDM6Gv3zW5sF2qkokmGttWPqXqgCsEdvSBH1pbjUHbKXbr4x9d3
eO55yMZ6TR/nmJCj9Azc3dTEJ7XFiaKfHvyBbByGZ8D+Op2oAvzwNxn1hDI92Vqa
3OPieSzNB0rmymeZDY/tssdjZUlr6JBi4TqQmBmqp7qqJxzJUHQLgPtgIQKBgGyM
VutTJB/+INwdrnC9VAMsci8BkAVR0DfifTCSCsKiXsZykwMuEpJ10kV9uh9WUqiU
FFwG4LTfeU3WrxSEP+1fR+oSROwp1dl6yyiJ/Gw75KyEbvFETzq+OIOTVIEjuV0c
CVjG4hjZOPgI9yBCF9uYJlDoFyKnerKb/dVOD7BtAoGBAND2mWCRPC+klOEDlB13
EWemxRgsi1KaClrahiDCmLRzYK6Pyh9DCvW+f9Z8LHblzPWpL+UgafpeCy2DNvi/
OT1ukWAsUbMgjSwuRjhI0+4urxcm3K2/jhypnAY/sysHuNMoVJ6wpRIxXoLmuHfa
+kVsyLMtFjfB09gPiIqN1BUd
-----END PRIVATE KEY-----`;

/** The synthetic key pair, for a test that runs its own loopback TLS server. */
export const FIXTURE_TLS = { key: PRIVATE_KEY, cert: CERTIFICATE } as const;

const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy"] as const;
const RELAY_VARIABLES = ["NODE_EXTRA_CA_CERTS", "OTHERSIDE_CONFIG_DIR"] as const;
const cleanups: (() => Promise<void>)[] = [];
const repo = join(import.meta.dir, "..", "..", "..", "..");
const relayBuild = join(repo, "scripts", "build-native-tls-relay.ts");
const relaySources = join(repo, "native", "tls-relay");
const relayBinary = join(repo, "src", "engine", "transport", "native", "tls-relay.bin");
let relayBuilt = false;

/** Whether the relay on disk is newer than everything it is built from. */
function relayIsCurrent(): boolean {
  if (!existsSync(relayBinary)) return false;
  const builtAt = statSync(relayBinary).mtimeMs;
  const inputs = readdirSync(relaySources).map((name) => join(relaySources, name));
  return [relayBuild, ...inputs].every((path) => statSync(path).mtimeMs <= builtAt);
}

// Each build gives another digest, so one that replaced the relay while another file's
// tests run would change what they installed.
async function buildRelayOnce(): Promise<void> {
  if (relayBuilt || relayIsCurrent()) return;
  const build = Bun.spawn([process.execPath, "run", relayBuild], {
    cwd: repo,
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
  if (code !== 0) throw new Error(`building the TLS relay failed (${code}): ${stderr}`);
  relayBuilt = true;
}

/**
 * Runs this file's requests through a relay built from the current sources that trusts the
 * synthetic certificate and installs itself under a disposable config folder.
 */
export function useFixtureRelay(): void {
  let saved: (string | undefined)[] = [];
  let folder = "";
  // A cold Go cache can take longer to compile than any individual transport test.
  beforeAll(buildRelayOnce, 120_000);
  beforeAll(async () => {
    saved = RELAY_VARIABLES.map((name) => process.env[name]);
    folder = mkdtempSync(join(tmpdir(), "tls-relay-fixture-"));
    const bundle = join(folder, "fixture-ca.pem");
    writeFileSync(bundle, CERTIFICATE);
    process.env.NODE_EXTRA_CA_CERTS = bundle;
    process.env.OTHERSIDE_CONFIG_DIR = join(folder, "config");
    await stopTlsRelay();
  });
  afterAll(async () => {
    await stopTlsRelay();
    RELAY_VARIABLES.forEach((name, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
    removeScratch(folder);
  });
}

export function isolateTransportFixtures(): void {
  useFixtureRelay();
  let savedProxy: (string | undefined)[] = [];
  beforeEach(() => {
    savedProxy = PROXY_VARIABLES.map((name) => process.env[name]);
    for (const name of PROXY_VARIABLES) delete process.env[name];
  });
  afterEach(async () => {
    try {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    } finally {
      PROXY_VARIABLES.forEach((name, index) => {
        const value = savedProxy[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    }
  });
}

export function requestInput(overrides: Partial<Http1RequestInput> = {}): Http1RequestInput {
  return {
    url: new URL("https://localhost/rpc?q=a%20b"),
    headerLines: ["User-Agent: fixture", "Content-Type: application/json"],
    payload: Buffer.from('{"prompt":"ação 漢字"}', "utf8"),
    ...overrides,
  };
}

export async function* byteParts(...parts: (string | Buffer)[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield typeof part === "string" ? Buffer.from(part) : part;
}

export function chunkedBody(text: string): string {
  return `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n0\r\n\r\n`;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture has no TCP port");
  return address.port;
}

export async function startHttpFixture(reply: (socket: tls.TLSSocket) => void | Promise<void>) {
  const sockets = new Set<Socket>();
  let received: Buffer = Buffer.alloc(0);
  let connectHead = "";
  let alpn = "";
  let closed = false;
  let markClosed = () => {};
  const socketClosed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  };
  const origin = tls.createServer(
    { key: PRIVATE_KEY, cert: CERTIFICATE, ALPNProtocols: ["http/1.1"] },
    (socket) => {
      track(socket);
      alpn = socket.alpnProtocol || "";
      socket.once("close", () => {
        closed = true;
        markClosed();
      });
      let answered = false;
      socket.on("data", (data: Buffer) => {
        received = Buffer.concat([received, data]);
        const headEnd = received.indexOf("\r\n\r\n");
        if (headEnd < 0 || answered) return;
        const head = received.subarray(0, headEnd).toString("latin1");
        const body = received.subarray(headEnd + 4);
        const length = Number(head.match(/\r\nContent-Length: (\d+)/i)?.[1] ?? 0);
        if (
          /\r\nTransfer-Encoding: chunked/i.test(head)
            ? !body.includes(Buffer.from("\r\n0\r\n\r\n"))
            : body.length < length
        )
          return;
        answered = true;
        Promise.resolve(reply(socket)).catch((error: unknown) =>
          socket.destroy(error instanceof Error ? error : new Error(String(error))),
        );
      });
    },
  );
  origin.on("connection", track);
  origin.on("tlsClientError", () => {});
  const port = await listen(origin);
  const proxy = createProxy((socket) => {
    track(socket);
    let buffer: Buffer = Buffer.alloc(0);
    const readConnect = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", readConnect);
      connectHead = buffer.subarray(0, end + 4).toString("latin1");
      const upstream = connect({ host: "127.0.0.1", port }, () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (buffer.length > end + 4) upstream.write(buffer.subarray(end + 4));
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      track(upstream);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
    };
    socket.on("data", readConnect);
  });
  const proxyPort = await listen(proxy);
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      [origin, proxy].map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  });
  return {
    port,
    received: () => received,
    connectHead: () => connectHead,
    alpn: () => alpn,
    isClosed: () => closed,
    closed: socketClosed,
  };
}

export async function sendFragments(
  socket: tls.TLSSocket,
  parts: (string | Buffer)[],
): Promise<void> {
  for (const part of parts) {
    await new Promise<void>((resolve, reject) =>
      socket.write(part, (error) => (error ? reject(error) : resolve())),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
