import { io, type Socket } from "socket.io-client";

import { cortexUrl, DEVICE_REVOKED_CODE, reportDeviceRevoked } from "./cortex.ts";

export interface BroadcastFrame {
  event: string;
  payload: Record<string, unknown>;
}

export interface RealtimeChannel {
  readonly connected: boolean;
  send(frame: BroadcastFrame): void;
  sendVolatile(frame: BroadcastFrame): void;
  onBroadcast: (frame: BroadcastFrame) => void;
  close(): void;
}

export interface SubscribeOptions {
  topic: string;
  accessToken?: string | (() => Promise<string>);
  onBroadcast?: (frame: BroadcastFrame) => void;
  onError?: (err: Error) => void;
  onReconnect?: () => void;
  onEventsAppended?: (payload: Record<string, unknown>) => void;
  onConnectionState?: (connected: boolean) => void;
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

type Shared = {
  socket: Socket;
  token: string;
  refCount: number;
  rooms: Map<string, Set<(event: string, payload: Record<string, unknown>) => void>>;
  revoked: boolean;
};

/** The acknowledgement the broker returns for `join`, `broadcast` and `auth.refresh`. */
interface SocketAck {
  ok?: boolean;
  error?: string;
}

let shared: Shared | null = null;

/**
 * A socket whose credential belongs to a revoked device never connects again:
 * it is closed and dropped, and the credential's local trust is erased once.
 * Any other refusal (an expired or unknown token) stays recoverable through the
 * next token refresh.
 */
async function endRevokedSocket(sh: Shared): Promise<void> {
  if (sh.revoked) return;
  sh.revoked = true;
  try {
    sh.socket.disconnect();
  } catch {
    /* ignore */
  }
  if (shared === sh) shared = null;
  if (sh.token) await reportDeviceRevoked(sh.token);
}

/** Ends the socket when an acknowledgement reports its credential's device as revoked. */
async function endIfRevokedAck(sh: Shared, ack: SocketAck | undefined): Promise<boolean> {
  if (ack?.error !== DEVICE_REVOKED_CODE) return false;
  await endRevokedSocket(sh);
  return true;
}

function ensureSocket(token: string | null): Shared {
  const key = token ?? "";
  if (shared?.token === key) return shared;
  if (shared) {
    try {
      shared.socket.disconnect();
    } catch {
      /* ignore */
    }
    shared = null;
  }
  const socket = io(cortexUrl(), {
    path: "/socket.io",
    transports: ["websocket", "polling"],
    auth: token ? { token } : {},
    autoConnect: true,
    reconnection: true,
    reconnectionDelay: RECONNECT_BASE_MS,
    reconnectionDelayMax: RECONNECT_MAX_MS,
  });
  const rooms = new Map<string, Set<(event: string, payload: Record<string, unknown>) => void>>();
  socket.onAny((event: string, ...args: unknown[]) => {
    // Room-targeted server emits arrive as (event, payload) without room id;
    // handlers are registered per-room and we fan-out to all room listeners.
    const payload =
      args[0] && typeof args[0] === "object"
        ? (args[0] as Record<string, unknown>)
        : { value: args[0] };
    for (const listeners of rooms.values()) {
      for (const fn of listeners) fn(event, payload);
    }
  });
  const sh: Shared = { socket, token: key, refCount: 0, rooms, revoked: false };
  socket.on("connect_error", (error: Error) => {
    if (error.message === DEVICE_REVOKED_CODE) void endRevokedSocket(sh);
  });
  socket.on("error", (error: unknown) => {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : error;
    if (code === DEVICE_REVOKED_CODE) void endRevokedSocket(sh);
  });
  socket.on("disconnect", (reason: string) => {
    // A server disconnect also ends expired credentials, so revalidate rather
    // than treating the disconnect alone as proof of revocation.
    if (reason === "io server disconnect" && !sh.revoked && sh.refCount > 0) socket.connect();
  });
  shared = sh;
  return sh;
}

async function resolveToken(opts: SubscribeOptions): Promise<string | null> {
  if (typeof opts.accessToken === "function") return opts.accessToken();
  if (typeof opts.accessToken === "string" && opts.accessToken.length > 0) return opts.accessToken;
  // Pair rooms allow guest sockets (CLI pre-auth handshake).
  if (opts.topic.startsWith("pair:")) return null;
  throw new Error("socket join requires access token");
}

function emitAck<T = unknown>(socket: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.timeout(15_000).emit(event, payload, (err: Error | null, res: T) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

/**
 * Subscribe to a cortex Socket.IO room. Topic is the room name without prefix tricks
 * (`user:{uid}:env`, `session:{id}:events`, `pair:{nonce}`).
 */
export function subscribeChannel(opts: SubscribeOptions): Promise<RealtimeChannel> {
  return (async () => {
    const token = await resolveToken(opts);
    const sh = ensureSocket(token);
    sh.refCount += 1;
    const room = opts.topic;

    const joinRes = await emitAck<SocketAck | undefined>(sh.socket, "join", room);
    if (!joinRes?.ok) {
      sh.refCount -= 1;
      await endIfRevokedAck(sh, joinRes);
      throw new Error(`channel join failed: ${joinRes?.error ?? "unknown"}`);
    }

    const listeners = sh.rooms.get(room) ?? new Set();
    sh.rooms.set(room, listeners);

    const onEvent = (event: string, payload: Record<string, unknown>) => {
      if (event === "events.appended") {
        if (opts.onEventsAppended) opts.onEventsAppended(payload);
        else opts.onReconnect?.();
        return;
      }
      // Skip internal socket.io events
      if (event.startsWith("connect") || event === "disconnect") return;
      channel.onBroadcast({ event, payload });
    };
    listeners.add(onEvent);

    let closed = false;
    let generation = 0;
    let rejoinTimer: ReturnType<typeof setTimeout> | undefined;
    const rejoin = async (): Promise<void> => {
      const joiningGeneration = generation;
      try {
        const ack = await emitAck<SocketAck | undefined>(sh.socket, "join", room);
        if (closed || joiningGeneration !== generation || !sh.socket.connected) return;
        if (await endIfRevokedAck(sh, ack)) return;
        if (closed || joiningGeneration !== generation || !sh.socket.connected) return;
        if (!ack?.ok) throw new Error(`channel rejoin failed: ${ack?.error ?? "unknown"}`);
        opts.onReconnect?.();
      } catch (err) {
        if (closed || joiningGeneration !== generation || !sh.socket.connected) return;
        opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        rejoinTimer = setTimeout(() => void rejoin(), RECONNECT_BASE_MS);
      }
    };
    const onReconnect = () => {
      generation += 1;
      opts.onConnectionState?.(true);
      void rejoin();
    };
    const onDisconnect = () => {
      generation += 1;
      clearTimeout(rejoinTimer);
      opts.onConnectionState?.(false);
    };
    sh.socket.on("connect", onReconnect);
    sh.socket.on("disconnect", onDisconnect);
    opts.onConnectionState?.(sh.socket.connected);

    const channel: RealtimeChannel = {
      get connected() {
        return !closed && sh.socket.connected;
      },
      onBroadcast: opts.onBroadcast ?? (() => {}),
      sendVolatile(frame) {
        if (closed || !sh.socket.connected) return;
        sh.socket.volatile.emit("broadcast", { room, event: frame.event, payload: frame.payload });
      },
      send(frame) {
        void emitAck<SocketAck | undefined>(sh.socket, "broadcast", {
          room,
          event: frame.event,
          payload: frame.payload,
        })
          .then((ack) => endIfRevokedAck(sh, ack))
          .catch((err) => opts.onError?.(err instanceof Error ? err : new Error(String(err))));
      },
      close() {
        if (closed) return;
        closed = true;
        generation += 1;
        clearTimeout(rejoinTimer);
        sh.socket.off("disconnect", onDisconnect);
        listeners.delete(onEvent);
        if (listeners.size === 0) sh.rooms.delete(room);
        sh.socket.off("connect", onReconnect);
        void emitAck(sh.socket, "leave", room).catch(() => {});
        sh.refCount -= 1;
        if (sh.refCount <= 0) {
          try {
            sh.socket.disconnect();
          } catch {
            /* ignore */
          }
          if (shared === sh) shared = null;
        }
      },
    };
    return channel;
  })();
}

/** Refresh JWT on the shared socket without dropping rooms. */
export async function refreshSocketAuth(accessToken: string): Promise<boolean> {
  const sh = shared;
  if (!sh) return false;
  sh.token = accessToken;
  sh.socket.auth = { token: accessToken };
  if (!sh.socket.connected) {
    sh.socket.connect();
    return true;
  }
  let res: SocketAck | undefined;
  try {
    res = await emitAck<SocketAck | undefined>(sh.socket, "auth.refresh", {
      token: accessToken,
    });
  } catch {
    return false;
  }
  await endIfRevokedAck(sh, res);
  return !!res?.ok;
}
