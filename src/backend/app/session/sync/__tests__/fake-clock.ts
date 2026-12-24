import type { SyncClock } from "../backoff.ts";

interface ScheduledTask {
  id: number;
  atMs: number;
  periodMs: number | null;
  fn: () => void;
}

export class FakeSyncClock implements SyncClock {
  private currentMs: number;
  private nextId = 1;
  private readonly tasks = new Map<number, ScheduledTask>();
  private randomFn: () => number;

  constructor(startMs = 1_000_000, randomFn: () => number = () => 0.5) {
    this.currentMs = startMs;
    this.randomFn = randomFn;
  }

  now(): number {
    return this.currentMs;
  }

  random(): number {
    return this.randomFn();
  }

  setRandom(fn: () => number): void {
    this.randomFn = fn;
  }

  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { id, atMs: this.currentMs + Math.max(0, ms), periodMs: null, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.tasks.delete(handle as unknown as number);
  }

  setInterval(fn: () => void, ms: number): ReturnType<typeof setInterval> {
    const id = this.nextId;
    this.nextId += 1;
    const periodMs = Math.max(1, ms);
    this.tasks.set(id, { id, atMs: this.currentMs + periodMs, periodMs, fn });
    return id as unknown as ReturnType<typeof setInterval>;
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.tasks.delete(handle as unknown as number);
  }

  pendingCount(): number {
    return this.tasks.size;
  }

  async flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async advanceBy(ms: number): Promise<void> {
    const targetMs = this.currentMs + ms;
    await this.flushMicrotasks();
    while (true) {
      let earliest: ScheduledTask | null = null;
      for (const task of this.tasks.values()) {
        if (task.atMs > targetMs) continue;
        if (
          earliest === null ||
          task.atMs < earliest.atMs ||
          (task.atMs === earliest.atMs && task.id < earliest.id)
        ) {
          earliest = task;
        }
      }
      if (earliest === null) break;
      this.currentMs = earliest.atMs;
      if (earliest.periodMs !== null) {
        earliest.atMs += earliest.periodMs;
      } else {
        this.tasks.delete(earliest.id);
      }
      earliest.fn();
      await this.flushMicrotasks();
    }
    this.currentMs = targetMs;
    await this.flushMicrotasks();
  }
}
