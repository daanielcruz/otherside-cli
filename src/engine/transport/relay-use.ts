import { type KeepaliveClock, systemClock } from "./http2-keepalive.ts";

/** Counts what is using something, and says when nothing has used it for the idle period. */
export class RelayUse {
  private held = 0;
  private cancelIdle: (() => void) | null = null;

  constructor(
    private readonly idleMilliseconds: number,
    private readonly onIdle: () => void,
    private readonly clock: KeepaliveClock = systemClock,
  ) {}

  /** Holds it in use until the returned function runs; running that again does nothing. */
  hold(): () => void {
    this.held += 1;
    this.cancelIdle?.();
    this.cancelIdle = null;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held -= 1;
      if (this.held === 0) this.startCountdown();
    };
  }

  private startCountdown(): void {
    this.cancelIdle = this.clock.schedule(this.idleMilliseconds, () => {
      this.cancelIdle = null;
      this.onIdle();
    });
  }
}
