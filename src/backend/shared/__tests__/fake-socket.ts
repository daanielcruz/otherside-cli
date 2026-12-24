import { mock } from "bun:test";

type Listener = (...args: unknown[]) => void;

/** A Socket.IO client socket that acknowledges every emit at once, `{ ok: true }` unless set. */
export class FakeSocket {
  connected = true;
  auth: Record<string, unknown> = {};
  connectCalls = 0;
  disconnectCalls = 0;
  readonly emitted: Array<{ event: string; payload: unknown }> = [];
  readonly acks = new Map<string, unknown>();
  ackHandler?: (event: string, payload: unknown) => unknown;
  readonly heldAcks = new Map<string, Listener>();
  readonly holdAckEvents = new Set<string>();
  readonly volatileEmitted: Array<{ event: string; payload: unknown }> = [];
  readonly volatile = {
    emit: (event: string, payload: unknown): void => {
      if (this.connected) this.volatileEmitted.push({ event, payload });
    },
  };
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly anyListeners = new Set<Listener>();

  onAny(listener: Listener): this {
    this.anyListeners.add(listener);
    return this;
  }

  on(event: string, listener: Listener): this {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  off(event: string, listener: Listener): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  timeout(): { emit: (event: string, payload: unknown, ack: Listener) => void } {
    return {
      emit: (event, payload, ack) => {
        this.emitted.push({ event, payload });
        if (this.holdAckEvents.has(event)) this.heldAcks.set(event, ack);
        else ack(null, this.ackHandler?.(event, payload) ?? this.acks.get(event) ?? { ok: true });
      },
    };
  }

  disconnect(): this {
    this.disconnectCalls += 1;
    this.connected = false;
    this.serverEmit("disconnect");
    return this;
  }

  connect(): this {
    this.connectCalls += 1;
    this.connected = true;
    this.serverEmit("connect");
    return this;
  }

  /** Delivers an event the way the client library raises it to its listeners. */
  serverEmit(event: string, ...args: unknown[]): void {
    for (const listener of this.anyListeners) listener(event, ...args);
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
}

export interface FakeSocketIo {
  /** Every socket opened since installation, oldest first. */
  sockets: FakeSocket[];
  /** Optional ack handler applied to newly created sockets. */
  ackHandler?: ((event: string, payload: unknown) => unknown) | undefined;
  restore(): void;
}

/** Replaces the Socket.IO client with fake sockets until `restore` runs. */
export async function installFakeSocketIo(): Promise<FakeSocketIo> {
  const realSocketIo = await import("socket.io-client");
  const sockets: FakeSocket[] = [];
  const handle: FakeSocketIo = {
    sockets,
    ackHandler: undefined,
    restore: () => mock.module("socket.io-client", () => realSocketIo),
  };
  mock.module("socket.io-client", () => ({
    io: () => {
      const socket = new FakeSocket();
      if (handle.ackHandler) socket.ackHandler = handle.ackHandler;
      sockets.push(socket);
      return socket;
    },
  }));
  return handle;
}
