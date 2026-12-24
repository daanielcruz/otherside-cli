import type { KeepaliveClock } from "../http2-keepalive.ts";

interface Scheduled {
  at: number;
  run: () => void;
}

/** A keepalive clock that moves only when a test advances it. */
export class ManualClock implements KeepaliveClock {
  private time = 0;
  private readonly pending = new Set<Scheduled>();

  now(): number {
    return this.time;
  }

  schedule(milliseconds: number, run: () => void): () => void {
    const entry = { at: this.time + Math.max(0, milliseconds), run };
    this.pending.add(entry);
    return () => this.pending.delete(entry);
  }

  /** Moves time forward, running everything that falls due on the way, in order. */
  advance(milliseconds: number): void {
    const until = this.time + milliseconds;
    while (true) {
      const next = [...this.pending]
        .filter((entry) => entry.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.pending.delete(next);
      this.time = next.at;
      next.run();
    }
    this.time = until;
  }
}
