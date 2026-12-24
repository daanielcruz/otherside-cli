import type { ApprovalNoticeClock } from "@/engine/voice/approval-notice.ts";

export interface ManualApprovalNoticeClock extends ApprovalNoticeClock {
  /** Moves time forward, running what falls due on the way, in order. */
  advance(ms: number): void;
}

/** A clock that moves only when told to, so a test of the approval notice never sleeps. */
export function manualApprovalNoticeClock(): ManualApprovalNoticeClock {
  let now = 0;
  let nextId = 0;
  const scheduled = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    schedule(delayMs, run) {
      const id = nextId++;
      scheduled.set(id, { at: now + delayMs, run });
      return () => scheduled.delete(id);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...scheduled.entries()]
          .filter(([, entry]) => entry.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        const [id, entry] = due;
        scheduled.delete(id);
        now = entry.at;
        entry.run();
      }
      now = end;
    },
  };
}
