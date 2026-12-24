import { describe, expect, test } from "bun:test";
import { createMonitorEventStream } from "../events.ts";
import { createLineBatcher, type Schedule } from "../line-batch.ts";
import { createTokenBucket } from "../rate-limit.ts";

interface ManualClock {
  now: () => number;
  advance: (ms: number) => void;
}

function manualClock(): ManualClock {
  let time = 0;
  return { now: () => time, advance: (ms) => (time += ms) };
}

// Windows only close when the test says so.
function heldWindows(): { schedule: Schedule; closeAll: () => void } {
  const open = new Set<() => void>();
  return {
    schedule: (callback) => {
      open.add(callback);
      return () => open.delete(callback);
    },
    closeAll: () => {
      const callbacks = [...open];
      open.clear();
      for (const callback of callbacks) callback();
    },
  };
}

describe("createLineBatcher", () => {
  test("lines printed within one window form one event", () => {
    const events: string[] = [];
    const windows = heldWindows();
    const batcher = createLineBatcher((event) => events.push(event), windows.schedule);
    batcher.accept("first\nsec");
    batcher.accept("ond\n\n   \n");
    expect(events).toEqual([]);
    windows.closeAll();
    expect(events).toEqual(["first\nsecond"]);
  });

  test("an unfinished line waits for its end", () => {
    const events: string[] = [];
    const windows = heldWindows();
    const batcher = createLineBatcher((event) => events.push(event), windows.schedule);
    batcher.accept("partial");
    windows.closeAll();
    expect(events).toEqual([]);
    expect(batcher.drain()).toBe("partial");
  });

  test("clips a long line and a long event", () => {
    const events: string[] = [];
    const windows = heldWindows();
    const batcher = createLineBatcher((event) => events.push(event), windows.schedule);
    batcher.accept(`${"a".repeat(600)}\n`);
    windows.closeAll();
    expect(events[0]).toBe(`${"a".repeat(500)}...(truncated)`);
    batcher.accept(`${Array.from({ length: 10 }, () => "b".repeat(400)).join("\n")}\n`);
    windows.closeAll();
    expect(events[1]?.length).toBe(3_000 + "\n...(truncated)".length);
    expect(events[1]?.endsWith("\n...(truncated)")).toBe(true);
  });
});

describe("createTokenBucket", () => {
  test("gives its capacity at once, then one token per refill", () => {
    const clock = manualClock();
    const bucket = createTokenBucket(2, 1_000, clock.now);
    expect([bucket.tryTake(), bucket.tryTake(), bucket.tryTake()]).toEqual([true, true, false]);
    clock.advance(999);
    expect(bucket.tryTake()).toBe(false);
    clock.advance(1);
    expect(bucket.tryTake()).toBe(true);
  });
});

describe("createMonitorEventStream", () => {
  function stream(clock: ManualClock) {
    const delivered: string[] = [];
    const windows = heldWindows();
    let stops = 0;
    const events = createMonitorEventStream({
      deliver: (event) => delivered.push(event),
      stopSource: () => {
        stops += 1;
        return true;
      },
      now: clock.now,
      schedule: windows.schedule,
    });
    const emit = (line: string): void => {
      events.accept(`${line}\n`);
      windows.closeAll();
    };
    return { events, delivered, emit, stops: () => stops };
  }

  test("delivers each batch and counts it", () => {
    const { events, delivered, emit } = stream(manualClock());
    emit("tick 1");
    emit("tick 2");
    expect(delivered).toEqual(["tick 1", "tick 2"]);
    expect(events.deliveredCount()).toBe(2);
  });

  test("reports what the rate held back before the next event", () => {
    const clock = manualClock();
    const { delivered, emit } = stream(clock);
    for (let index = 0; index < 13; index++) emit(`line ${index}`);
    expect(delivered).toHaveLength(10);
    clock.advance(2_000);
    emit("after the pause");
    expect(delivered.slice(10)).toEqual([
      "[3 events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]",
      "after the pause",
    ]);
  });

  test("stops a source that keeps flooding past thirty seconds", () => {
    const clock = manualClock();
    const { events, delivered, emit, stops } = stream(clock);
    for (let elapsed = 0; elapsed < 40_000; elapsed += 100) {
      emit("flood");
      clock.advance(100);
    }
    expect(stops()).toBe(1);
    expect(events.isClosed()).toBe(true);
    expect(delivered.at(-1)).toMatch(
      /^\[Monitor stopped — too much output \(\d+ events suppressed over 3[01]s\)\. Restart with a more selective source\.\]$/,
    );
  });

  test("hands back the last lines when the source ends", () => {
    const { events, delivered } = stream(manualClock());
    events.accept("done\nno newline");
    expect(events.finish()).toBe("done\nno newline");
    expect(delivered).toEqual([]);
    expect(events.finish()).toBeUndefined();
  });
});
