import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { connect as netConnect, type Socket } from "node:net";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { nativeHelpersRoot } from "@/kernel/std/fs/paths.ts";
import type { KeepaliveClock } from "./http2-keepalive.ts";
import { RelayUse } from "./relay-use.ts";

/**
 * The TLS relay: a Go program the cli starts on the first connection it needs
 * and stops once no connection has gone through it for a while; the next one
 * starts it again. Each loopback connection to it carries one TLS
 * connection, which the relay dials (through the HTTPS proxy when one is set)
 * and handshakes with Go's crypto/tls; the cli then speaks HTTP/1.1 plaintext
 * over the loopback socket. A relay that cannot start fails the request: the
 * cli never opens these connections with its own TLS instead.
 */

const RELAY_DIRECTORY_PREFIX = "tls-relay-";
const RELAY_READY_TIMEOUT_MS = 10_000;
const RELAY_IDLE_STOP_MS = 5 * 60 * 1000;
const STALE_RELAY_AGE_MS = 24 * 60 * 60 * 1000;
const TOKEN_VARIABLE = "OTHERSIDE_TLS_RELAY_TOKEN";
const ERROR_PREFIX = "antigravity transport";
const NEWLINE = 0x0a;
const HTTPS_PORT = 443;

/** The application protocol a relayed connection speaks, offered alone in the hello's ALPN. */
export type RelayProtocol = "http/1.1" | "h2";

export interface RelayTarget {
  host: string;
  port: number;
  proxy: URL | null;
  protocol: RelayProtocol;
}

/** The HTTPS proxy every relayed connection tunnels through, when one is set. */
export function configuredProxy(): URL | null {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  return proxy ? new URL(proxy) : null;
}

/** The relayed connection that carries requests to an https `url`. */
export function relayTargetFor(url: URL, protocol: RelayProtocol): RelayTarget {
  if (url.protocol !== "https:") {
    throw new Error(`HTTP transport requires HTTPS, received ${url.protocol}`);
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port) || HTTPS_PORT,
    proxy: configuredProxy(),
    protocol,
  };
}

interface RunningRelay {
  port: number;
  token: string;
  child: Subprocess<"pipe", "pipe", "pipe">;
}

interface RelayAnswer {
  ok?: boolean;
  error?: string;
  code?: string;
}

let running: Promise<RunningRelay> | null = null;
let relayUse = relayUseOn();

function relayUseOn(clock?: KeepaliveClock): RelayUse {
  return new RelayUse(RELAY_IDLE_STOP_MS, () => void stopTlsRelay(), clock);
}

export function _setRelayClockForTesting(clock: KeepaliveClock | null): void {
  relayUse = relayUseOn(clock ?? undefined);
}

function relayError(message: string, code?: string, cause?: unknown): Error {
  const error = new Error(`${ERROR_PREFIX}: ${message}`, cause ? { cause } : undefined);
  if (code) Object.assign(error, { code });
  return error;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fileDigest(path: string): Promise<string | null> {
  try {
    return sha256(await readFile(path));
  } catch {
    return null;
  }
}

async function embeddedRelay(): Promise<Uint8Array> {
  try {
    const { relayBinaryPath } = await import("./tls-relay-binary.ts");
    return await Bun.file(relayBinaryPath).bytes();
  } catch (cause) {
    throw relayError(
      "the TLS relay is not part of this build (bun run scripts/build-native-tls-relay.ts)",
      undefined,
      cause,
    );
  }
}

/** Removes relays other builds installed more than a day ago. */
async function removeOtherVersions(keep: string): Promise<void> {
  const root = nativeHelpersRoot();
  const entries = await readdir(root).catch(() => [] as string[]);
  const cutoff = Date.now() - STALE_RELAY_AGE_MS;
  await Promise.allSettled(
    entries
      .filter((name) => name.startsWith(RELAY_DIRECTORY_PREFIX) && name !== keep)
      .map(async (name) => {
        const path = join(root, name);
        const { mtimeMs } = await stat(path);
        if (mtimeMs < cutoff) await rm(path, { recursive: true, force: true });
      }),
  );
}

/**
 * Writes the embedded relay to a path named after its digest, once, and checks
 * the bytes there before every start, so a damaged or replaced file is rewritten.
 */
async function installedRelay(): Promise<string> {
  const bytes = await embeddedRelay();
  const digest = sha256(bytes);
  const directoryName = `${RELAY_DIRECTORY_PREFIX}${digest.slice(0, 16)}`;
  const directory = join(nativeHelpersRoot(), directoryName);
  const executable = join(directory, process.platform === "win32" ? "tls-relay.exe" : "tls-relay");
  if ((await fileDigest(executable)) === digest) return executable;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = `${executable}.${process.pid}.${randomBytes(4).toString("hex")}`;
  await writeFile(staging, bytes, { mode: 0o700 });
  await rename(staging, executable);
  if ((await fileDigest(executable)) !== digest) {
    throw relayError("the installed TLS relay does not match the one this build carries");
  }
  await removeOtherVersions(directoryName);
  return executable;
}

async function readReadyLine(child: RunningRelay["child"]): Promise<string> {
  const reader = child.stdout.getReader();
  let buffered = Buffer.alloc(0);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(relayError("the TLS relay did not report ready")),
      RELAY_READY_TIMEOUT_MS,
    );
  });
  try {
    while (true) {
      const newline = buffered.indexOf(NEWLINE);
      if (newline >= 0) return buffered.subarray(0, newline).toString("utf8");
      const { value, done } = await Promise.race([reader.read(), timeout]);
      if (done) {
        const detail = (await new Response(child.stderr).text().catch(() => "")).trim();
        throw relayError(`the TLS relay exited before it was ready${detail ? ` (${detail})` : ""}`);
      }
      buffered = Buffer.concat([buffered, value]);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

async function launchRelay(): Promise<RunningRelay> {
  const executable = await installedRelay();
  const token = randomBytes(32).toString("hex");
  // GODEBUG would change what crypto/tls offers; the relay runs on its defaults.
  const { GODEBUG: _ignored, ...environment } = process.env;
  const child = Bun.spawn([executable], {
    env: { ...environment, [TOKEN_VARIABLE]: token },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    // Off the terminal's foreground job: the tab would show the relay's name as the program
    // running, and Ctrl+C would reach it.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  try {
    const ready = JSON.parse(await readReadyLine(child)) as { port?: unknown };
    if (typeof ready.port !== "number") throw relayError("the TLS relay reported no port");
    // The relay ends when its stdin closes, which happens when this process exits.
    child.unref();
    return { port: ready.port, token, child };
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function startRelay(): Promise<RunningRelay> {
  try {
    return await launchRelay();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(ERROR_PREFIX)) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw relayError(`the TLS relay could not start (${detail})`, undefined, error);
  }
}

/** The running relay, started on first use and again after it has exited. */
function runningRelay(): Promise<RunningRelay> {
  if (running === null) {
    const starting = startRelay();
    const forget = (): void => {
      if (running === starting) running = null;
    };
    starting.then((relay) => relay.child.exited.then(forget), forget);
    running = starting;
  }
  return running;
}

function readAnswer(socket: Socket): Promise<RelayAnswer> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const cleanup = (): void => {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
      socket.pause();
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const newline = buffered.indexOf(NEWLINE);
      if (newline < 0) return;
      cleanup();
      const rest = buffered.subarray(newline + 1);
      if (rest.length > 0) socket.unshift(rest);
      try {
        resolve(JSON.parse(buffered.subarray(0, newline).toString("utf8")) as RelayAnswer);
      } catch (error) {
        reject(relayError("the TLS relay sent an unreadable answer", undefined, error));
      }
    };
    const onClose = (): void => {
      cleanup();
      reject(relayError("the TLS relay closed the connection", "ECONNRESET"));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.once("error", onError);
  });
}

/**
 * Opens a TLS connection to `target` through the relay. The returned socket
 * carries the connection's plaintext; destroying it closes the TLS connection.
 * Cancelling stops the dial, the proxy tunnel or the handshake where it is.
 */
export async function openRelayedConnection(
  target: RelayTarget,
  signal: AbortSignal | undefined,
): Promise<Socket> {
  signal?.throwIfAborted();
  const release = relayUse.hold();
  try {
    const relay = await runningRelay();
    signal?.throwIfAborted();
    const socket = await dialThroughRelay(relay, target, signal);
    if (socket.destroyed) release();
    else socket.once("close", release);
    return socket;
  } catch (error) {
    release();
    throw error;
  }
}

async function dialThroughRelay(
  relay: RunningRelay,
  target: RelayTarget,
  signal: AbortSignal | undefined,
): Promise<Socket> {
  const socket = netConnect({ host: "127.0.0.1", port: relay.port });
  socket.setMaxListeners(0);
  const onAbort = (): void => {
    socket.destroy();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await once(socket, "connect", signal ? { signal } : {});
    socket.write(
      `${JSON.stringify({
        token: relay.token,
        host: target.host,
        port: target.port,
        proxy: target.proxy?.href ?? "",
        protocol: target.protocol,
      })}\n`,
    );
    const answer = await readAnswer(socket);
    if (!answer.ok)
      throw relayError(answer.error ?? "the TLS relay refused the connection", answer.code);
    return socket;
  } catch (error) {
    socket.destroy();
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Stops the relay; the next connection starts a new one. */
export async function stopTlsRelay(): Promise<void> {
  const current = running;
  running = null;
  const relay = await current?.catch(() => null);
  if (!relay) return;
  relay.child.kill();
  await relay.child.exited;
}
