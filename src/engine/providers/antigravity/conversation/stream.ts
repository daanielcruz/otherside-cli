import { once } from "node:events";
import http2 from "node:http2";
import type { KeptHttp2Connection } from "@/engine/transport/http2-kept-connection.ts";
import { connectHttp2 } from "@/engine/transport/http2-session.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { GRPC_LIBRARY_AGENT, userAgent } from "../fingerprint.ts";
import { grpcFrame, readGrpcFrames } from "../voice-protobuf.ts";

const GRPC_OK = 0;

/** How a stream ended: with the service's status, or broken before one arrived. */
export type StreamEnd =
  | { kind: "status"; code: number; message: string }
  | { kind: "broken"; message: string };

export interface GrpcStreamListener {
  onMessage(message: Buffer): void;
  /** Called once, whoever ended the stream. */
  onEnd(end: StreamEnd): void;
}

export interface GrpcStream {
  send(message: Buffer): void;
  /** No more messages from this side; the service may still answer and close. */
  halfClose(): void;
  /** Abandons the stream at once. */
  reset(): void;
}

/** Where a stream is opened: on a connection of its own, or on one kept for a sign-in. */
export type GrpcConnection =
  | { kind: "own" }
  | { kind: "kept"; connection: KeptHttp2Connection; signIn: string };

export interface GrpcStreamTarget {
  origin: string;
  path: string;
  accessToken: string;
  /** The voice stream names the product before the gRPC library; the recogniser names the library alone. */
  agent: "product" | "library";
  connection: GrpcConnection;
}

export function streamEndedWell(end: StreamEnd): boolean {
  return end.kind === "status" && end.code === GRPC_OK;
}

function statusOf(headers: http2.IncomingHttpHeaders): StreamEnd | null {
  const status = headers["grpc-status"];
  if (status === undefined) return null;
  const message = headers["grpc-message"];
  return {
    kind: "status",
    code: Number(status),
    message: typeof message === "string" ? decodeURIComponent(message) : "",
  };
}

/** A call the service has not answered yet, and how to let go of what carries it. */
interface OpenedCall {
  call: http2.ClientHttp2Stream;
  /** The connection was already open, so a loss before the answer may be its age. */
  reused: boolean;
  release(): void;
}

async function openCall(
  target: GrpcStreamTarget,
  fresh: boolean,
  signal: AbortSignal,
): Promise<OpenedCall> {
  const url = new URL(target.origin);
  const headers = {
    ":method": "POST",
    ":scheme": url.protocol.slice(0, -1),
    ":path": target.path,
    ":authority": `${url.hostname}:${url.port || "443"}`,
    "content-type": "application/grpc",
    "user-agent":
      target.agent === "library" ? GRPC_LIBRARY_AGENT : `${userAgent()} ${GRPC_LIBRARY_AGENT}`,
    te: "trailers",
    authorization: `Bearer ${target.accessToken}`,
  };
  const { connection } = target;
  if (connection.kind === "kept") {
    const kept = await connection.connection.request(target.origin, connection.signIn, {
      headers,
      signal,
      fresh,
    });
    return { call: kept.stream, reused: kept.reused, release: () => {} };
  }
  const session = await connectHttp2(target.origin, { signal, messageCredit: true });
  // The call opens once the service's settings are in and acknowledged, never before.
  await once(session, "remoteSettings", { signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const call = session.request(headers);
  session.on("error", (error: Error) => call.destroy(error));
  // The connection's GOAWAY follows the call's reset, never precedes it.
  return { call, reused: false, release: () => setImmediate(() => session.close()) };
}

/** Ends a call from this side with one RST_STREAM (CANCEL) and no empty end-of-stream frame. */
function cancelCall(call: http2.ClientHttp2Stream): void {
  // close() sends both; destroying with an abort sends the reset alone.
  if (!call.closed) call.destroy(Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }));
}

/**
 * One two-way gRPC call with this provider's identity and nothing added. The
 * connection is dialed in the background: messages sent meanwhile go out, in
 * order, once the call is open. A call on a kept connection that is lost before
 * the service answers is opened once more on a new connection, with every
 * message sent so far, and the listener sees only that call.
 */
export function openGrpcStream(target: GrpcStreamTarget, listener: GrpcStreamListener): GrpcStream {
  const dialing = new AbortController();
  const unanswered: Buffer[] = [];
  let waiting: Buffer[] = [];
  let draining = true;
  let answered = false;
  let current: OpenedCall | null = null;
  let incoming: Buffer = Buffer.alloc(0);
  let status: StreamEnd | null = null;
  let halfClosed = false;
  let ended = false;

  const end = (result: StreamEnd): void => {
    if (ended) return;
    ended = true;
    dialing.abort();
    if (current) {
      cancelCall(current.call);
      current.release();
    }
    listener.onEnd(result);
  };

  const attach = (opened: OpenedCall): void => {
    current = opened;
    const { call } = opened;
    const live = (): boolean => !ended && current === opened;
    const lost = (message: string): void => {
      if (!live()) return;
      if (answered || !opened.reused) {
        end(status ?? { kind: "broken", message });
        return;
      }
      current = null;
      cancelCall(call);
      incoming = Buffer.alloc(0);
      status = null;
      open(true);
    };
    call.on("response", (headers) => {
      if (!live()) return;
      answered = true;
      unanswered.length = 0;
      const httpStatus = Number(headers[":status"]);
      if (httpStatus !== 200) end({ kind: "broken", message: `HTTP ${httpStatus}` });
      else status = statusOf(headers) ?? status;
    });
    call.on("data", (chunk: Buffer) => {
      if (!live()) return;
      try {
        const parsed = readGrpcFrames(Buffer.concat([incoming, chunk]));
        incoming = parsed.rest;
        for (const message of parsed.messages) listener.onMessage(message);
      } catch (error) {
        end({ kind: "broken", message: errorMessage(error) });
      }
    });
    call.on("trailers", (headers) => {
      if (live()) status = statusOf(headers) ?? status;
    });
    // The service's side is over once its trailers are in, whatever this side still sends.
    const finish = (): void => lost("the stream closed without a status");
    call.on("end", finish);
    call.on("close", finish);
    call.on("error", (error: Error) => lost(error.message));
    // What was sent before the call opened leaves one message per DATA frame, each written
    // on its own turn; written together they would leave in one frame. Later sends wait behind it.
    waiting = [...unanswered];
    draining = true;
    const flush = (): void => {
      if (!live()) return;
      const next = waiting.shift();
      if (next === undefined) {
        draining = false;
        if (halfClosed) call.end();
        return;
      }
      call.write(grpcFrame(next), () => setImmediate(flush));
    };
    flush();
  };

  const open = (fresh: boolean): void => {
    openCall(target, fresh, dialing.signal).then(
      (opened) => {
        if (!ended) {
          attach(opened);
          return;
        }
        cancelCall(opened.call);
        opened.release();
      },
      (error: unknown) => end({ kind: "broken", message: errorMessage(error) }),
    );
  };
  open(false);

  return {
    send(message) {
      if (ended || halfClosed) return;
      if (!answered) unanswered.push(message);
      if (current && !draining) current.call.write(grpcFrame(message));
      else if (answered) waiting.push(message);
    },
    halfClose() {
      if (ended || halfClosed) return;
      halfClosed = true;
      if (current && !draining) current.call.end();
    },
    reset() {
      end({ kind: "broken", message: "reset by this client" });
    },
  };
}
