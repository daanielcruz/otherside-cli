import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import WebSocket, { type RawData } from "ws";
import { get as getTask } from "@/engine/background/tasks/background.ts";
import { registerSourceShell, stopBackgroundShell } from "@/engine/tools/builtins/background.ts";
import { generateTaskId } from "@/kernel/std/id.ts";
import { isBlockedAddress } from "./address-guard.ts";
import { startMonitorWatch } from "./watch.ts";

/** A larger frame is dropped and the socket closed. */
export const MAX_FRAME_BYTES = 1_048_576;

const BLOCKED_RANGE = "in a private, link-local, or cloud-metadata range";

export interface SocketMonitorInput {
  description: string;
  timeoutMs: number;
  url: string;
  protocols?: string[] | undefined;
  parentToolCallId: string;
  isSidechain: boolean;
  ownerId?: string | undefined;
  sessionId?: string | undefined;
}

interface DialTarget {
  url: string;
  headers?: Record<string, string>;
  /** Answers the socket's own lookup with the address already checked. */
  lookup?: LookupFunction;
}

class UnreachableHostError extends Error {}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function resolvedAddresses(hostname: string): Promise<string[]> {
  try {
    const found = await lookup(hostname, { all: true });
    if (found.length === 0) throw new UnreachableHostError(`could not resolve ${hostname}`);
    return found.map((entry) => entry.address);
  } catch (error) {
    if (error instanceof UnreachableHostError) throw error;
    throw new UnreachableHostError(`could not resolve ${hostname}: ${errorText(error)}`);
  }
}

function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

/**
 * Where the socket really dials. A host that is or resolves to a blocked
 * address is refused, and the socket is pinned to the address just checked,
 * so a second lookup cannot lead it elsewhere: a plain `ws:` URL names the
 * address itself, a `wss:` one keeps its name for TLS and answers its own lookup.
 */
async function dialTarget(url: string): Promise<DialTarget> {
  const parsed = new URL(url);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname) !== 0) {
    if (isBlockedAddress(hostname))
      throw new UnreachableHostError(`the address is ${BLOCKED_RANGE}`);
    return { url };
  }
  const addresses = await resolvedAddresses(hostname);
  const blocked = addresses.find(isBlockedAddress);
  if (blocked !== undefined) {
    throw new UnreachableHostError(`${hostname} resolves to ${blocked}, which is ${BLOCKED_RANGE}`);
  }
  const pinned = addresses.find((address) => isIP(address) === 4) ?? addresses[0] ?? hostname;
  if (parsed.protocol === "wss:") return { url, lookup: pinnedLookup(pinned) };
  const host = parsed.host;
  parsed.hostname = isIP(pinned) === 6 ? `[${pinned}]` : pinned;
  return { url: parsed.toString(), headers: { Host: host } };
}

function payloadBytes(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((total, part) => total + part.length, 0);
  if (data instanceof ArrayBuffer) return data.byteLength;
  return data.length;
}

function frameText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

/**
 * Opens a WebSocket whose text frames are the monitor's events. A binary frame
 * is reported by its size, and the socket's errors and close are told as
 * notices of the watch; the close ends it.
 */
export async function startSocketMonitor(
  input: SocketMonitorInput,
): Promise<{ id: string } | { error: string }> {
  let opened: WebSocket;
  try {
    const target = await dialTarget(input.url);
    opened = new WebSocket(target.url, input.protocols, {
      ...(target.headers !== undefined ? { headers: target.headers } : {}),
      ...(target.lookup !== undefined ? { lookup: target.lookup } : {}),
      maxPayload: MAX_FRAME_BYTES,
    });
  } catch (error) {
    const host = new URL(input.url).hostname;
    return { error: `Monitor cannot open a WebSocket to ${host}: ${errorText(error)}.` };
  }

  const id = generateTaskId("s");
  const isRunning = (): boolean => getTask(id)?.status === "running";
  const stop = (): boolean =>
    "ok" in stopBackgroundShell(id, { reason: "Monitor stopped", suppressRootNotification: true });
  const watch = startMonitorWatch({
    taskId: id,
    description: input.description,
    timeoutMs: input.timeoutMs,
    ownerId: input.ownerId,
    sessionId: input.sessionId,
    stopSource: stop,
    stderrFile: () => undefined,
  });
  const close = (): void => {
    watch.stop();
    opened.terminate();
  };
  const source = registerSourceShell({
    id,
    displayCommand: input.description,
    parentToolCallId: input.parentToolCallId,
    isSidechain: input.isSidechain,
    ownerId: input.ownerId,
    sessionId: input.sessionId,
    close,
  });
  if ("error" in source) {
    close();
    return source;
  }
  let upgradeRejected = false;

  opened.on("message", (data: RawData, isBinary: boolean) => {
    if (!isRunning()) return;
    const bytes = payloadBytes(data);
    if (bytes > MAX_FRAME_BYTES) {
      watch.notify(`[Dropped ${bytes}-byte frame (exceeds ${MAX_FRAME_BYTES}); closing]`);
      stop();
      return;
    }
    const line = isBinary ? `[binary frame, ${bytes} bytes]` : frameText(data);
    source.record(`${line}\n`);
    watch.accept(`${line}\n`);
  });
  opened.on("unexpected-response", (_request, response) => {
    upgradeRejected = true;
    response.resume();
    if (isRunning()) watch.notify(`[WebSocket upgrade rejected: HTTP ${response.statusCode ?? 0}]`);
    opened.terminate();
  });
  opened.on("error", (error: Error) => {
    if (isRunning() && !upgradeRejected) watch.notify(`[WebSocket error: ${error.message}]`);
  });
  opened.on("close", (code: number, reason: Buffer) => {
    const last = watch.finish();
    if (!isRunning()) return;
    if (last !== undefined) watch.notify(last);
    const said = reason.length > 0 ? ` ${reason.toString("utf8")}` : "";
    watch.notify(`[WebSocket closed: ${code}${said}]`);
    stop();
  });

  return { id };
}
