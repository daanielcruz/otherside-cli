import http2 from "node:http2";
import { type HelloTap, startHelloTap } from "./client-hello.ts";
import { FIXTURE_TLS } from "./http1-fixture.ts";

/** A stream the h2 origin accepted: its request headers and what the client sent on it. */
export interface H2Request {
  headers: http2.IncomingHttpHeaders;
  stream: http2.ServerHttp2Stream;
}

/**
 * A loopback HTTP/2 server over TLS behind a hello tap: `origin` reaches it
 * through the tap, which keeps every ClientHello; each session records the
 * protocol its TLS handshake chose.
 */
export interface H2Origin {
  origin: string;
  tap: HelloTap;
  /** The ALPN protocol each session's handshake chose, in arrival order. */
  protocols: (string | false)[];
  requests: H2Request[];
  close(): Promise<void>;
}

export async function startH2Origin(
  onRequest: (request: H2Request) => void = ({ stream }) => {
    stream.respond({ ":status": 200 });
    stream.end();
  },
  alpn: string[] = ["h2"],
): Promise<H2Origin> {
  const protocols: (string | false)[] = [];
  const requests: H2Request[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createSecureServer({ ...FIXTURE_TLS, ALPNProtocols: alpn });
  server.on("tlsClientError", () => {});
  server.on("session", (session) => {
    sessions.add(session);
    session.on("error", () => {});
    session.once("close", () => sessions.delete(session));
    protocols.push(session.alpnProtocol ?? false);
  });
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    stream.on("error", () => {});
    const request = { headers, stream };
    requests.push(request);
    onRequest(request);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("h2 origin has no TCP port");
  const tap = await startHelloTap(address.port);
  return {
    origin: `https://localhost:${tap.port}`,
    tap,
    protocols,
    requests,
    close: async () => {
      for (const session of sessions) session.destroy();
      await tap.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
