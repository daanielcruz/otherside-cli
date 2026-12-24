import type { BashBatchSlot, BashMessageBatch } from "@/kernel/std/types/request.ts";

let nextBashBatchId = 0;

export interface ManagedBashMessageBatch extends BashMessageBatch {
  openGroup(): void;
}

interface SlotRecord {
  readonly promise: Promise<void>;
  settled: boolean;
  detached: boolean;
  onDetached: (() => void) | null;
}

export function createBashMessageBatch(): ManagedBashMessageBatch {
  nextBashBatchId += 1;
  const batchId = nextBashBatchId;
  let nextIndex = 0;
  let priorGroupsDone = Promise.resolve();
  let pendingBarriers = 0;
  const priorRunningSlots = new Set<SlotRecord>();
  let currentGroupSlots: SlotRecord[] = [];

  const notifyPriorDetached = (waiters: Set<() => void>): void => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const detachWaiters = new Set<() => void>();

  return {
    openGroup(): void {
      const running = currentGroupSlots.filter((slot) => !slot.settled);
      currentGroupSlots = [];
      if (running.length === 0) return;

      for (const slot of running) {
        priorRunningSlots.add(slot);
        if (!slot.detached) {
          slot.onDetached = () => notifyPriorDetached(detachWaiters);
        }
      }
      if (running.some((slot) => slot.detached)) {
        notifyPriorDetached(detachWaiters);
      }

      pendingBarriers += 1;
      const groupBarrier = Promise.allSettled(running.map((slot) => slot.promise)).then(() => {
        for (const slot of running) {
          priorRunningSlots.delete(slot);
          slot.onDetached = null;
        }
      });
      priorGroupsDone = priorGroupsDone
        .then(() => groupBarrier)
        .finally(() => {
          pendingBarriers -= 1;
        });
    },
    claim(): BashBatchSlot {
      const index = nextIndex;
      nextIndex += 1;
      const ready = priorGroupsDone;
      const isReadyNow = pendingBarriers === 0;
      const hasPriorDetached = (): boolean => {
        for (const prior of priorRunningSlots) {
          if (!prior.settled && prior.detached) return true;
        }
        return false;
      };
      const whenPriorDetached = hasPriorDetached()
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            detachWaiters.add(resolve);
          });

      let releaseSlot = (): void => {};
      const promise = new Promise<void>((resolve) => {
        releaseSlot = resolve;
      });
      const record: SlotRecord = {
        promise,
        settled: false,
        detached: false,
        onDetached: null,
      };
      currentGroupSlots.push(record);

      return {
        batchId,
        index,
        ready,
        isReadyNow,
        hasPriorDetached,
        whenPriorDetached,
        markDetached: () => {
          if (record.detached) return;
          record.detached = true;
          record.onDetached?.();
        },
        done: () => {
          if (record.settled) return;
          record.settled = true;
          priorRunningSlots.delete(record);
          record.onDetached = null;
          releaseSlot();
        },
      };
    },
  };
}
