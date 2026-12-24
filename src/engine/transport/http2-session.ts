import { once } from "node:events";
import http2, { type ClientHttp2Session } from "node:http2";
import { connect as netConnect, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { SESSION_OWN_WINDOW, withMessageCredit } from "./http2-message-credit.ts";
import { openRelayedConnection, relayTargetFor } from "./tls-relay.ts";

const HTTP_PORT = 80;

export interface Http2ConnectOptions {
  signal?: AbortSignal;
  /** Called whenever bytes arrive on the connection, whatever frame they carry. */
  onRead?: () => void;
  /** The connection does not keep the process alive. */
  unref?: boolean;
  /** Receive credit follows the stream's length-prefixed messages instead of the session's own pacing. */
  messageCredit?: boolean;
}

async function openPlainConnection(url: URL, signal: AbortSignal | undefined): Promise<Socket> {
  signal?.throwIfAborted();
  const socket = netConnect({
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port) || HTTP_PORT,
  });
  try {
    await once(socket, "connect", signal ? { signal } : {});
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** The socket as HTTP/2 reads it, with every arrival reported first. */
function readingReported(socket: Socket, onRead: () => void): Duplex {
  const reported = new Duplex({
    read() {
      socket.resume();
    },
    write(chunk, _encoding, callback) {
      socket.write(chunk, callback);
    },
    final(callback) {
      socket.end(callback);
    },
    destroy(error, callback) {
      socket.destroy(error ?? undefined);
      callback(error);
    },
  });
  socket.on("data", (chunk: Buffer) => {
    onRead();
    if (!reported.push(chunk)) socket.pause();
  });
  socket.once("end", () => reported.push(null));
  socket.once("error", (error) => reported.destroy(error));
  socket.once("close", () => reported.destroy());
  return reported;
}

/**
 * Opens an HTTP/2 client session to `origin`. For an https origin the TLS
 * connection is the relay's, offering h2 alone, and the runtime's HTTP/2 runs
 * over the relayed plaintext. A plain http origin (a local endpoint) is spoken
 * to directly, with no TLS to shape. Cancelling stops the dial where it is.
 */
export async function connectHttp2(
  origin: string,
  options: Http2ConnectOptions = {},
): Promise<ClientHttp2Session> {
  const url = new URL(origin);
  const { signal, onRead } = options;
  const socket =
    url.protocol === "http:"
      ? await openPlainConnection(url, signal)
      : await openRelayedConnection(relayTargetFor(url, "h2"), signal);
  if (options.unref) socket.unref();
  let session: ClientHttp2Session;
  if (options.messageCredit) {
    const paced = withMessageCredit(socket, onRead);
    session = http2.connect(url.origin, {
      createConnection: () => paced,
      settings: { initialWindowSize: SESSION_OWN_WINDOW },
    });
    session.setLocalWindowSize(SESSION_OWN_WINDOW);
  } else {
    const carried: Duplex = onRead ? readingReported(socket, onRead) : socket;
    session = http2.connect(url.origin, { createConnection: () => carried });
  }
  if (options.unref) session.unref();
  return session;
}
