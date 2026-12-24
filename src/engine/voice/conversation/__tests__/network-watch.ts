import dgram from "node:dgram";
import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";

const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(["127.0.0.1", "::1"]);

export interface NetworkActivity {
  /** Every UDP destination sent to; anything outside loopback is refused, not sent. */
  sentTo: string[];
  refused: string[];
  /** Local addresses UDP sockets were bound to (node:dgram is built on Bun's UDP socket). */
  boundTo: string[];
  /** Hosts given to the resolver; only IP literals are resolved, names are refused. */
  lookedUp: string[];
  /** TCP or TLS connections, fetches, WebSockets and Bun TCP sockets, none of which are allowed. */
  opened: string[];
  /** Loopback fetches a watch that admits loopback let through. */
  reached: string[];
}

export interface WatchOptions {
  /** Lets fetches reach a local fake on loopback; every other fetch stays refused. */
  admitLoopback?: boolean;
}

export function isLoopback(address: string): boolean {
  return LOOPBACK_ADDRESSES.has(address);
}

export function isLoopbackUrl(url: string): boolean {
  return isLoopback(new URL(url).hostname.replace(/^\[|\]$/g, ""));
}

function firstString(values: unknown[]): string | undefined {
  const found = values.find((value) => typeof value === "string");
  return typeof found === "string" ? found : undefined;
}

/**
 * Records every way the code under test could reach the network while `run` is in flight.
 * UDP may reach loopback only; every other kind of connection is refused with an error.
 */
export async function watchNetwork<Value>(
  run: () => Promise<Value>,
  options: WatchOptions = {},
): Promise<{ value: Value; activity: NetworkActivity }> {
  const activity: NetworkActivity = {
    sentTo: [],
    refused: [],
    boundTo: [],
    lookedUp: [],
    opened: [],
    reached: [],
  };
  const admitted = (url: string): boolean => {
    if (options.admitLoopback !== true || !isLoopbackUrl(url)) return false;
    activity.reached.push(url);
    return true;
  };
  const refuse = (what: string) => {
    activity.opened.push(what);
    throw new Error(`network access refused in this test: ${what}`);
  };
  const originals = {
    send: dgram.Socket.prototype.send,
    lookup: dns.lookup,
    connect: net.Socket.prototype.connect,
    tlsConnect: tls.connect,
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    bunConnect: Bun.connect,
    bunUdp: Bun.udpSocket,
  };
  dgram.Socket.prototype.send = function watchedSend(this: dgram.Socket, ...args: unknown[]) {
    const destination = firstString(args.slice(1)) ?? "127.0.0.1";
    activity.sentTo.push(destination);
    if (!isLoopback(destination)) {
      activity.refused.push(destination);
      return;
    }
    return Reflect.apply(originals.send, this, args);
  } as typeof originals.send;
  const watchedLookup = (...args: unknown[]) => {
    const host = String(args[0]);
    activity.lookedUp.push(host);
    if (net.isIP(host) !== 0) return Reflect.apply(originals.lookup, dns, args);
    // A name would be asked of the real resolver: answer it as unknown instead.
    const callback = args.findLast((argument) => typeof argument === "function");
    const error = Object.assign(new Error(`lookup refused in this test: ${host}`), {
      code: "ENOTFOUND",
    });
    if (typeof callback === "function") queueMicrotask(() => callback(error));
  };
  Object.assign(dns, { lookup: watchedLookup });
  net.Socket.prototype.connect = function refusedConnect(...args: unknown[]) {
    return refuse(`tcp ${JSON.stringify(args[0])}`);
  } as typeof originals.connect;
  Object.assign(tls, { connect: (...args: unknown[]) => refuse(`tls ${JSON.stringify(args[0])}`) });
  globalThis.fetch = Object.assign(
    (input: unknown, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return admitted(url) ? originals.fetch(url, init) : refuse(`fetch ${url}`);
    },
    { preconnect: () => refuse("fetch preconnect") },
  ) as typeof fetch;
  Object.assign(globalThis, {
    WebSocket: class RefusedWebSocket {
      constructor(url: unknown) {
        refuse(`websocket ${String(url)}`);
      }
    },
  });
  Object.assign(Bun, {
    connect: (options: unknown) => refuse(`bun socket ${JSON.stringify(options)}`),
    udpSocket: (options: { hostname?: string }) => {
      activity.boundTo.push(options.hostname ?? "0.0.0.0");
      return originals.bunUdp(options as Parameters<typeof Bun.udpSocket>[0]);
    },
  });
  try {
    const value = await run();
    return { value, activity };
  } finally {
    dgram.Socket.prototype.send = originals.send;
    Object.assign(dns, { lookup: originals.lookup });
    net.Socket.prototype.connect = originals.connect;
    Object.assign(tls, { connect: originals.tlsConnect });
    globalThis.fetch = originals.fetch;
    Object.assign(globalThis, { WebSocket: originals.WebSocket });
    Object.assign(Bun, { connect: originals.bunConnect, udpSocket: originals.bunUdp });
  }
}
