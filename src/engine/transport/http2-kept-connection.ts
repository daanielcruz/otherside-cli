import { once } from "node:events";
import type { ClientHttp2Session, ClientHttp2Stream, OutgoingHttpHeaders } from "node:http2";
import {
  ConnectionKeepalive,
  type KeepaliveClock,
  type KeepalivePolicy,
  systemClock,
} from "./http2-keepalive.ts";
import { connectHttp2, type Http2ConnectOptions } from "./http2-session.ts";
import { configuredProxy } from "./tls-relay.ts";

const PING_PAYLOAD_BYTES = 8;

export interface KeptRequest {
  headers: OutgoingHttpHeaders;
  signal?: AbortSignal;
  /** Let the current connection go and dial a new one. */
  fresh?: boolean;
}

/** A stream opened on a kept connection, and whether that connection was already open. */
export interface KeptStream {
  stream: ClientHttp2Stream;
  reused: boolean;
}

/** One HTTP/2 session held open between requests, watched by its keepalive. */
class KeptSession {
  private draining = false;
  readonly keepalive: ConnectionKeepalive;

  constructor(
    private readonly session: ClientHttp2Session,
    policy: KeepalivePolicy,
    clock: KeepaliveClock,
    onGone: (kept: KeptSession) => void,
  ) {
    this.keepalive = new ConnectionKeepalive(
      policy,
      {
        ping: () => this.ping(),
        giveUp: () => session.destroy(new Error("the connection stopped answering")),
        closeIdle: () => this.close(),
      },
      clock,
    );
    const gone = (): void => {
      this.draining = true;
      this.keepalive.stop();
      onGone(this);
    };
    session.on("goaway", () => {
      this.draining = true;
      onGone(this);
    });
    session.on("error", () => {});
    session.once("close", gone);
  }

  get usable(): boolean {
    return !this.draining && !this.session.closed && !this.session.destroyed;
  }

  request(headers: OutgoingHttpHeaders): ClientHttp2Stream {
    const stream = this.session.request(headers);
    this.keepalive.streamOpened();
    stream.once("close", () => this.keepalive.streamClosed());
    return stream;
  }

  /** A stream, or null when the session refuses new ones (a GOAWAY not yet seen as an event). */
  tryRequest(headers: OutgoingHttpHeaders): ClientHttp2Stream | null {
    try {
      return this.request(headers);
    } catch {
      this.close();
      return null;
    }
  }

  /** No new streams; the open ones finish first. */
  close(): void {
    this.draining = true;
    this.keepalive.stop();
    if (!this.session.closed) this.session.close();
  }

  private ping(): void {
    if (!this.usable) return;
    this.session.ping(Buffer.alloc(PING_PAYLOAD_BYTES), () => {});
  }
}

interface Slot {
  key: string;
  session: Promise<KeptSession>;
}

/**
 * One HTTP/2 connection kept open across requests, for one origin and one sign-in at a time.
 * The first request dials it; later ones reuse it while it is usable. While a stream is open
 * the keepalive pings a silent connection and gives up one that does not answer; with no
 * stream open for the idle period it is closed. A server GOAWAY, a lost connection or a
 * request for another origin, proxy or sign-in empties the slot, and the next request dials
 * anew (another sign-in closes the previous connection). The connection never keeps the
 * process alive.
 */
export class KeptHttp2Connection {
  private slot: Slot | null = null;

  constructor(
    private readonly policy: KeepalivePolicy,
    private readonly clock: KeepaliveClock = systemClock,
    private readonly dialing: Pick<Http2ConnectOptions, "messageCredit"> = {},
  ) {}

  /**
   * Opens a stream on the kept connection, dialing it first when there is none usable for
   * `signIn` (an opaque name of the sign-in, never a credential). `fresh` lets the current
   * connection go and dials a new one.
   */
  async request(origin: string, signIn: string, opening: KeptRequest): Promise<KeptStream> {
    const key = `${new URL(origin).origin}|${configuredProxy()?.href ?? "direct"}|${signIn}`;
    const current = this.slot;
    if (current?.key === key && !opening.fresh) {
      const kept = await current.session.catch(() => null);
      const stream = kept?.usable ? kept.tryRequest(opening.headers) : null;
      if (stream) return { stream, reused: true };
      if (this.slot === current) this.slot = null;
      return this.request(origin, signIn, opening);
    }
    if (current)
      void current.session.then(
        (previous) => previous.close(),
        () => {},
      );
    const dialing = this.dial(origin, opening.signal);
    const slot: Slot = { key, session: dialing };
    this.slot = slot;
    try {
      const kept = await dialing;
      return { stream: kept.request(opening.headers), reused: false };
    } catch (error) {
      if (this.slot === slot) this.slot = null;
      throw error;
    }
  }

  /** Lets the current connection go; open streams on it finish first. */
  close(): void {
    const current = this.slot;
    this.slot = null;
    void current?.session.then(
      (kept) => kept.close(),
      () => {},
    );
  }

  private async dial(origin: string, signal: AbortSignal | undefined): Promise<KeptSession> {
    let kept: KeptSession | null = null;
    const session = await connectHttp2(origin, {
      ...this.dialing,
      ...(signal ? { signal } : {}),
      onRead: () => kept?.keepalive.heard(),
      unref: true,
    });
    // The first stream opens once the peer's settings are in, never before.
    await once(session, "remoteSettings", signal ? { signal } : {}).catch((error: unknown) => {
      session.destroy();
      throw error;
    });
    kept = new KeptSession(session, this.policy, this.clock, (gone) => this.forget(gone));
    return kept;
  }

  private forget(gone: KeptSession): void {
    const current = this.slot;
    if (!current) return;
    void current.session.then(
      (kept) => {
        if (kept === gone && this.slot === current) this.slot = null;
      },
      () => {},
    );
  }
}
