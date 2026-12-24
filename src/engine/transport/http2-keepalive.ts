/** When a kept HTTP/2 connection is checked and when it is let go. */
export interface KeepalivePolicy {
  /** A PING goes out once nothing has been read for this long while a stream is open. */
  pingAfterSilenceMilliseconds: number;
  /** Nothing read this long after a PING gives the connection up. */
  pingTimeoutMilliseconds: number;
  /** With no stream open this long, the connection is closed. */
  idleCloseMilliseconds: number;
}

/** Time as the keepalive reads it; tests drive it by hand. */
export interface KeepaliveClock {
  now(): number;
  /** Runs `run` after `milliseconds`; the returned function cancels it. */
  schedule(milliseconds: number, run: () => void): () => void;
}

export interface KeepaliveActions {
  ping(): void;
  /** The connection stopped answering: give it up at once. */
  giveUp(): void;
  /** No stream has been open for the idle period: close it gently. */
  closeIdle(): void;
}

export const systemClock: KeepaliveClock = {
  now: () => performance.now(),
  schedule(milliseconds, run) {
    const timer = setTimeout(run, milliseconds);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/**
 * Watches one connection. While a stream is open and nothing has been read for the silence
 * period, a PING goes out; if still nothing is read within the timeout, the connection is
 * given up. With no stream open the watch sleeps instead of pinging, and the first stream
 * opened after such a sleep is preceded by a PING. With no stream open for the idle period,
 * the connection is closed.
 */
export class ConnectionKeepalive {
  private lastReadAt: number;
  private heardSinceCheck = false;
  private pingOutstanding = false;
  private openStreams = 0;
  private asleep = false;
  private stopped = false;
  private cancelCheck: (() => void) | null = null;
  private cancelIdle: (() => void) | null = null;

  constructor(
    private readonly policy: KeepalivePolicy,
    private readonly actions: KeepaliveActions,
    private readonly clock: KeepaliveClock = systemClock,
  ) {
    this.lastReadAt = clock.now();
    this.checkIn(policy.pingAfterSilenceMilliseconds);
    this.startIdleCountdown();
  }

  /** Something arrived on the connection. */
  heard(): void {
    this.lastReadAt = this.clock.now();
    this.heardSinceCheck = true;
  }

  streamOpened(): void {
    if (this.stopped) return;
    this.openStreams += 1;
    this.cancelIdle?.();
    this.cancelIdle = null;
    if (!this.asleep) return;
    this.asleep = false;
    this.sendPing();
  }

  streamClosed(): void {
    if (this.stopped || this.openStreams === 0) return;
    this.openStreams -= 1;
    if (this.openStreams === 0) this.startIdleCountdown();
  }

  stop(): void {
    this.stopped = true;
    this.cancelCheck?.();
    this.cancelIdle?.();
    this.cancelCheck = this.cancelIdle = null;
  }

  private checkIn(milliseconds: number): void {
    this.cancelCheck?.();
    this.cancelCheck = this.clock.schedule(milliseconds, () => this.check());
  }

  private check(): void {
    this.cancelCheck = null;
    if (this.stopped) return;
    if (this.heardSinceCheck) {
      this.heardSinceCheck = false;
      this.pingOutstanding = false;
      this.checkIn(this.lastReadAt + this.policy.pingAfterSilenceMilliseconds - this.clock.now());
      return;
    }
    if (this.pingOutstanding) {
      this.stop();
      this.actions.giveUp();
      return;
    }
    if (this.openStreams === 0) {
      this.asleep = true;
      return;
    }
    this.sendPing();
  }

  private sendPing(): void {
    this.heardSinceCheck = false;
    this.pingOutstanding = true;
    this.actions.ping();
    this.checkIn(this.policy.pingTimeoutMilliseconds);
  }

  private startIdleCountdown(): void {
    this.cancelIdle?.();
    this.cancelIdle = this.clock.schedule(this.policy.idleCloseMilliseconds, () => {
      this.cancelIdle = null;
      if (this.stopped || this.openStreams > 0) return;
      this.stop();
      this.actions.closeIdle();
    });
  }
}
