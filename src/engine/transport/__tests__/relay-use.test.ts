import { describe, expect, test } from "bun:test";
import { RelayUse } from "@/engine/transport/relay-use.ts";

function manualClock() {
  const due = new Set<() => void>();
  return {
    clock: {
      now: () => 0,
      schedule(_milliseconds: number, run: () => void) {
        due.add(run);
        return () => void due.delete(run);
      },
    },
    waiting: () => due.size,
    elapse() {
      for (const run of [...due]) {
        due.delete(run);
        run();
      }
    },
  };
}

describe("RelayUse", () => {
  test("counts down only once the last holder has let go", () => {
    const time = manualClock();
    let idle = 0;
    const use = new RelayUse(1000, () => (idle += 1), time.clock);
    const first = use.hold();
    const second = use.hold();
    first();
    first();
    expect(time.waiting()).toBe(0);
    second();
    expect(time.waiting()).toBe(1);
    time.elapse();
    expect(idle).toBe(1);
  });

  test("a new holder cancels the countdown", () => {
    const time = manualClock();
    let idle = 0;
    const use = new RelayUse(1000, () => (idle += 1), time.clock);
    use.hold()();
    const release = use.hold();
    time.elapse();
    expect(idle).toBe(0);
    release();
    time.elapse();
    expect(idle).toBe(1);
  });
});
