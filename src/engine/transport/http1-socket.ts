import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Socket } from "node:net";
import { createGunzip } from "node:zlib";
import { configuredProxy, openRelayedConnection, relayTargetFor } from "./tls-relay.ts";

const CRLF = "\r\n";
const TRANSIENT_RESET_CODE = "ECONNRESET";

function transientTransportError(message: string, cause?: unknown): Error {
  const error = new Error(message, cause ? { cause } : undefined);
  Object.assign(error, { code: TRANSIENT_RESET_CODE });
  return error;
}

export interface Http1Response {
  status: number;
  headers: Map<string, string>;
  body: AsyncIterable<Uint8Array>;
}

export interface Http1RequestInput {
  url: URL;
  /** POST unless given; a GET goes out with no body. */
  method?: "GET" | "POST";
  headerLines: string[];
  payload: Buffer;
  abortSignal?: AbortSignal;
  /** Called once the whole request has been handed to the socket. */
  onRequestWritten?: () => void;
  poolPartition?: string;
  freshConnection?: boolean;
}

/**
 * How the body is framed: chunked (the streaming call; its headers already name
 * `Transfer-Encoding`), or sized, with `Content-Length` written at `contentLengthAt`
 * in `headerLines`.
 */
type Http1BodyFraming = { kind: "chunked" } | { kind: "sized"; contentLengthAt: number };

async function readUntilHeadersEnd(
  it: AsyncIterator<Buffer>,
  initial: Buffer = Buffer.alloc(0),
): Promise<{ head: string; rest: Buffer }> {
  let buf = initial;
  while (true) {
    const end = buf.indexOf("\r\n\r\n");
    if (end >= 0)
      return {
        head: buf.subarray(0, end).toString("latin1"),
        rest: buf.subarray(end + 4),
      };
    const { value, done } = await it.next();
    if (done)
      throw transientTransportError("antigravity transport: connection closed before headers");
    buf = Buffer.concat([buf, value]);
  }
}

// The TLS relay dials, tunnels through the proxy and handshakes; the socket it
// returns carries this connection's plaintext.
async function openSocket(url: URL, signal: AbortSignal | undefined): Promise<Socket> {
  return openRelayedConnection(relayTargetFor(url, "http/1.1"), signal);
}

// Write the request as separate socket.write calls — identical bytes on the
// wire, but no Buffer.concat materializing a full second copy of the payload
// (the request body is 1-2MB of history JSON; the copy was the dominant
// per-request allocation on this transport).
function writeRequest(socket: Socket, input: Http1RequestInput, framing: Http1BodyFraming): void {
  const { url, headerLines, payload } = input;
  const method = input.method ?? "POST";
  const requestLine = `${method} ${url.pathname}${url.search} HTTP/1.1`;
  const lines =
    framing.kind === "sized" && method === "POST"
      ? [
          ...headerLines.slice(0, framing.contentLengthAt),
          `Content-Length: ${payload.length}`,
          ...headerLines.slice(framing.contentLengthAt),
        ]
      : headerLines;
  const head = [requestLine, `Host: ${url.host}`, ...lines, "", ""].join(CRLF);
  const written = (error?: Error | null): void => {
    if (!error) input.onRequestWritten?.();
  };
  if (framing.kind === "sized") {
    socket.write(Buffer.from(head, "latin1"));
    socket.write(payload, written);
    return;
  }
  const size = payload.length.toString(16);
  socket.write(Buffer.from(`${head}${size}${CRLF}`, "latin1"));
  socket.write(payload);
  socket.write(Buffer.from(`${CRLF}0${CRLF}${CRLF}`, "latin1"), written);
}

const CHUNK_SIZE_LINE = /^([0-9a-f]+)(?:[ \t]*;[^\r\n]*)?$/i;

export async function* dechunk(
  src: AsyncIterable<Buffer>,
  boundary?: { reusable: boolean },
): AsyncGenerator<Buffer> {
  let buf = Buffer.alloc(0);
  let need = -1;
  let readingTrailers = false;
  for await (const chunk of src) {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      if (readingTrailers) {
        const nl = buf.indexOf(CRLF);
        if (nl < 0) break;
        buf = buf.subarray(nl + 2);
        if (nl === 0) {
          if (boundary && buf.length > 0) boundary.reusable = false;
          return;
        }
        continue;
      }
      if (need < 0) {
        const nl = buf.indexOf(CRLF);
        if (nl < 0) break;
        const sizeLine = buf.subarray(0, nl).toString("latin1");
        const sizeToken = CHUNK_SIZE_LINE.exec(sizeLine)?.[1];
        need = sizeToken === undefined ? Number.NaN : Number.parseInt(sizeToken, 16);
        if (!Number.isSafeInteger(need) || need < 0) {
          throw transientTransportError(
            `HTTP transport: malformed chunk size line (${JSON.stringify(sizeLine.slice(0, 32))})`,
          );
        }
        buf = buf.subarray(nl + 2);
        if (need === 0) {
          readingTrailers = true;
          continue;
        }
      }
      if (buf.length < need + 2) break;
      if (buf[need] !== 13 || buf[need + 1] !== 10) {
        throw transientTransportError("HTTP transport: missing CRLF after chunk data");
      }
      yield buf.subarray(0, need);
      buf = buf.subarray(need + 2);
      need = -1;
    }
  }
  throw transientTransportError("HTTP transport: connection closed before chunked body completed");
}

// Honor writable backpressure (unbounded gz.write buffering pinned whole
// receive buffers during bursts) and destroy the zlib context deterministically
// — native inflate state otherwise strands until GC finalization.
async function* gunzip(src: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const gz = createGunzip();
  // Losing drain/close race listeners accumulate during a backpressure burst
  // (bounded per response, freed on destroy) — keep the default-limit warning
  // off the terminal.
  gz.setMaxListeners(0);
  const writer = (async () => {
    for await (const chunk of src) {
      if (gz.destroyed) return;
      if (!gz.write(chunk)) {
        // Race close so a destroyed context (consumer break) releases the
        // writer instead of leaving it pending on a drain that never comes.
        await Promise.race([once(gz, "drain"), once(gz, "close")]);
        if (gz.destroyed) return;
      }
    }
    gz.end();
  })();
  writer.catch((err) => gz.destroy(err instanceof Error ? err : new Error(String(err))));
  try {
    yield* gz as AsyncIterable<Buffer>;
    await writer;
  } finally {
    gz.destroy();
  }
}

async function* rawBody(rest: Buffer, it: AsyncIterator<Buffer>): AsyncGenerator<Buffer> {
  if (rest.length > 0) yield rest;
  while (true) {
    const { value, done } = await it.next();
    if (done) return;
    yield value;
  }
}

async function* takeBytes(
  src: AsyncIterable<Buffer>,
  length: number,
  boundary: { reusable: boolean },
): AsyncGenerator<Buffer> {
  let remaining = length;
  if (remaining <= 0) return;
  for await (const chunk of src) {
    if (chunk.length >= remaining) {
      if (chunk.length > remaining) boundary.reusable = false;
      yield chunk.subarray(0, remaining);
      return;
    }
    yield chunk;
    remaining -= chunk.length;
  }
  throw transientTransportError(
    `HTTP transport: connection closed with ${remaining} body bytes missing`,
  );
}

function withSocketCleanup(
  socket: Socket,
  inner: AsyncIterable<Buffer>,
  completed: () => void = () => socket.destroy(),
): AsyncIterableIterator<Buffer> {
  let settled = false;
  const guarded = (async function* () {
    let finished = false;
    try {
      yield* inner;
      finished = true;
    } finally {
      settled = true;
      if (finished) completed();
      else socket.destroy();
    }
  })();
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => guarded.next(),
    return: () => {
      // Async-generator return queues behind a pending read; close first so that
      // read settles even when the peer stopped sending the rest of an error.
      if (!settled) socket.destroy();
      return guarded.return(undefined);
    },
  };
}

function parseHead(head: string): {
  status: number;
  headers: Map<string, string>;
} {
  const lines = head.split(CRLF);
  const status = Number.parseInt(lines[0]?.split(" ")[1] ?? "0", 10);
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).toLowerCase().trim();
    const value = line.slice(i + 1).trim();
    const previous = headers.get(name);
    if (name === "content-length" && previous !== undefined && previous !== value) {
      throw transientTransportError("HTTP transport: conflicting content lengths");
    }
    if ((name === "connection" || name === "transfer-encoding") && previous !== undefined) {
      headers.set(name, `${previous}, ${value}`);
    } else {
      headers.set(name, value);
    }
  }
  return { status, headers };
}

function hasCoding(value: string | undefined, coding: string): boolean {
  return value?.split(",").some((token) => token.trim().toLowerCase() === coding) ?? false;
}

function decodeBody(
  response: { status: number; headers: Map<string, string> },
  rest: Buffer,
  it: AsyncIterator<Buffer>,
  boundary: { reusable: boolean },
): AsyncIterable<Buffer> {
  const raw = rawBody(rest, it);
  const { status, headers } = response;
  if (status === 204 || status === 304) {
    if (rest.length > 0) boundary.reusable = false;
    return takeBytes(raw, 0, boundary);
  }
  const lengthHeader = headers.get("content-length");
  const contentLength = lengthHeader !== undefined ? Number.parseInt(lengthHeader, 10) : Number.NaN;
  if (contentLength === 0 && rest.length > 0) boundary.reusable = false;
  const framed = hasCoding(headers.get("transfer-encoding"), "chunked")
    ? dechunk(raw, boundary)
    : Number.isFinite(contentLength) && contentLength >= 0
      ? takeBytes(raw, contentLength, boundary)
      : raw;
  return hasCoding(headers.get("content-encoding"), "gzip") ? gunzip(framed) : framed;
}

export function sendChunkedRequest(input: Http1RequestInput): Promise<Http1Response> {
  return sendRequest(input, { kind: "chunked" });
}

export function sendSizedRequest(
  input: Http1RequestInput,
  contentLengthAt: number,
): Promise<Http1Response> {
  return sendRequest(input, { kind: "sized", contentLengthAt });
}

const idleSockets = new Map<string, Socket[]>();
const socketReaders = new WeakMap<Socket, AsyncIterator<Buffer>>();
const idleCleanup = new WeakMap<Socket, () => void>();
const activeLeases = new Map<string, Set<{ retired: boolean }>>();

function poolKey(input: Http1RequestInput): string | null {
  if (!input.poolPartition) return null;
  const auth = input.headerLines.find((line) => /^authorization:/i.test(line));
  if (!auth) return null;
  const fingerprint = createHash("sha256").update(auth).digest("hex");
  return `${input.url.origin}|${configuredProxy()?.href ?? "direct"}|${input.poolPartition}|${fingerprint}`;
}

function readerFor(socket: Socket): AsyncIterator<Buffer> {
  let reader = socketReaders.get(socket);
  if (reader === undefined) {
    reader = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    socketReaders.set(socket, reader);
    socket.once("close", () => socketReaders.delete(socket));
  }
  return reader;
}

function acquire(key: string | null): Socket | undefined {
  if (key === null) return undefined;
  const entries = idleSockets.get(key);
  while (entries?.length) {
    const socket = entries.pop()!;
    if (entries.length === 0 && idleSockets.get(key) === entries) idleSockets.delete(key);
    idleCleanup.get(socket)?.();
    idleCleanup.delete(socket);
    if (socket.destroyed || !socket.writable || !socket.readable || socket.readableLength > 0) {
      socket.destroy();
      continue;
    }
    socket.ref();
    return socket;
  }
  return undefined;
}

function release(key: string | null, socket: Socket): void {
  if (
    key === null ||
    socket.destroyed ||
    !socket.writable ||
    !socket.readable ||
    socket.readableLength > 0
  ) {
    socket.destroy();
    return;
  }
  const entries = idleSockets.get(key) ?? [];
  entries.push(socket);
  idleSockets.set(key, entries);
  socket.unref();
  const discard = (): void => {
    socket.off("error", onIdleError);
    socket.off("readable", onIdleData);
    idleCleanup.delete(socket);
    const index = entries.indexOf(socket);
    if (index >= 0) entries.splice(index, 1);
    if (!entries.length && idleSockets.get(key) === entries) idleSockets.delete(key);
  };
  const onIdleError = (): void => {
    socket.destroy();
  };
  const onIdleData = (): void => {
    if (socket.readableLength > 0) socket.destroy();
  };
  socket.once("close", discard);
  socket.once("error", onIdleError);
  socket.on("readable", onIdleData);
  // An idle connection stays until the server closes it; the client sets no idle limit.
  idleCleanup.set(socket, () => {
    socket.off("close", discard);
    socket.off("error", onIdleError);
    socket.off("readable", onIdleData);
  });
}

async function sendRequest(
  input: Http1RequestInput,
  framing: Http1BodyFraming,
): Promise<Http1Response> {
  const signal = input.abortSignal;
  const key = poolKey(input);
  if (input.freshConnection && key !== null) {
    for (const active of activeLeases.get(key) ?? []) active.retired = true;
    const entries = idleSockets.get(key) ?? [];
    idleSockets.delete(key);
    for (const idle of entries) {
      idleCleanup.get(idle)?.();
      idleCleanup.delete(idle);
      idle.destroy();
    }
  }
  const lease = { retired: false };
  const leases = key === null ? null : (activeLeases.get(key) ?? new Set());
  if (key !== null && leases !== null) {
    leases.add(lease);
    activeLeases.set(key, leases);
  }
  const finishLease = (): void => {
    if (key === null || leases === null) return;
    leases.delete(lease);
    if (!leases.size && activeLeases.get(key) === leases) activeLeases.delete(key);
  };
  let socket: Socket;
  try {
    socket =
      (input.freshConnection ? undefined : acquire(key)) ?? (await openSocket(input.url, signal));
  } catch (error) {
    finishLease();
    throw error;
  }
  const onAbort = (): void => {
    socket.destroy(new Error("aborted"));
  };
  const onClose = (): void => {
    signal?.removeEventListener("abort", onAbort);
    finishLease();
  };
  socket.once("close", onClose);
  if (signal) {
    if (signal.aborted) {
      socket.destroy();
      signal.throwIfAborted();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    writeRequest(socket, input, framing);
    const it = readerFor(socket);
    let rest: Buffer = Buffer.alloc(0);
    while (true) {
      const received = await readUntilHeadersEnd(it, rest);
      rest = received.rest;
      const response = parseHead(received.head);
      if (response.status === 101) throw new Error("HTTP transport: protocol upgrade unsupported");
      if (response.status >= 100 && response.status < 200) continue;
      const length = response.headers.get("content-length");
      if (
        length !== undefined &&
        (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))
      ) {
        throw transientTransportError("HTTP transport: invalid content length");
      }
      const transfer = response.headers.get("transfer-encoding");
      if (
        transfer !== undefined &&
        (transfer.trim().toLowerCase() !== "chunked" || length !== undefined)
      ) {
        throw transientTransportError("HTTP transport: unsupported or ambiguous transfer encoding");
      }
      const framed =
        transfer !== undefined ||
        length !== undefined ||
        response.status === 204 ||
        response.status === 304;
      const boundary = {
        reusable: framed && !hasCoding(response.headers.get("connection"), "close"),
      };
      return {
        ...response,
        body: withSocketCleanup(socket, decodeBody(response, rest, it, boundary), () => {
          signal?.removeEventListener("abort", onAbort);
          socket.off("close", onClose);
          finishLease();
          if (boundary.reusable)
            release(input.freshConnection || lease.retired ? null : key, socket);
          else socket.destroy();
        }),
      };
    }
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

export async function collectText(body: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const ERROR_BODY_IDLE_MS = 1000;
const ERROR_BODY_HARD_CAP_MS = 8000;
const ERROR_BODY_MAX_BYTES = 64 * 1024;

export async function collectErrorBody(body: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  const iter = body[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
  const hardDeadline = Date.now() + ERROR_BODY_HARD_CAP_MS;
  try {
    while (Date.now() < hardDeadline && total < ERROR_BODY_MAX_BYTES) {
      const remainingMs = hardDeadline - Date.now();
      const idleMs = chunks.length > 0 ? Math.min(ERROR_BODY_IDLE_MS, remainingMs) : remainingMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const idle = new Promise<"idle">((resolve) => {
          timer = setTimeout(() => resolve("idle"), Math.max(0, idleMs));
        });
        const next = await Promise.race([iter.next(), idle]);
        if (next === "idle" || next.done) break;
        const accepted = next.value.subarray(0, ERROR_BODY_MAX_BYTES - total);
        chunks.push(Buffer.from(accepted));
        total += accepted.length;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  } finally {
    await iter.return?.();
  }
  return Buffer.concat(chunks).toString("utf8");
}
