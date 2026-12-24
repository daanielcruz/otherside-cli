import type { InjectionQueue } from "@/harness/composer/injections.ts";

/** How a queue's entries left it, for an owner that keeps a durable account of them. */
export interface InjectionQueueObserver {
  /** Queued entries went out with a request. */
  delivered(): void;
  /** Queued entries were dropped unsent. */
  withdrawn(): void;
}

export function makeQueue(observer?: InjectionQueueObserver): InjectionQueue {
  const buf: string[] = [];
  return {
    drain() {
      const out = [...buf];
      buf.length = 0;
      if (out.length > 0) observer?.delivered();
      return out;
    },
    peek() {
      return buf;
    },
    push(s) {
      buf.push(s);
    },
    clear() {
      if (buf.length === 0) return;
      buf.length = 0;
      observer?.withdrawn();
    },
  };
}
