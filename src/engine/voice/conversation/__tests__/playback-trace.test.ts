import { describe, expect, it } from "bun:test";
import { OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import {
  CallClock,
  PacketOrder,
  ReplyTrace,
  TRACE_LIST_LIMIT,
} from "@/engine/voice/conversation/playback-trace.ts";

function traceOnClock() {
  const time = { now: 1_000 };
  const clock = new CallClock(
    () => time.now,
    () => Date.parse("2030-01-01T00:00:00.000Z"),
  );
  return { time, clock, trace: new ReplyTrace(clock, new PacketOrder(), time.now, 2) };
}

describe("a reply's trace", () => {
  it("keeps the first entries of a list and counts the rest", () => {
    const { time, trace } = traceOnClock();
    for (let sequence = 0; sequence < TRACE_LIST_LIMIT + 50; sequence += 1) {
      time.now += 20;
      trace.packet(sequence * 2, undefined, 100);
    }
    const gaps = trace.finish().sequenceGaps;
    expect(gaps.count).toBe(TRACE_LIST_LIMIT + 49);
    expect(gaps.entries).toHaveLength(TRACE_LIST_LIMIT);
    expect(gaps.omitted).toBe(49);
    expect(gaps.entries[0]).toEqual({ atMs: 40, missing: 1 });
  });

  it("puts wall-clock times on the reply from the call's start", () => {
    const { time, trace } = traceOnClock();
    time.now += 1_500;
    const detail = trace.finish();
    expect(detail.startedAt).toBe("2030-01-01T00:00:00.000Z");
    expect(detail.endedAt).toBe("2030-01-01T00:00:01.500Z");
  });

  it("takes the median of payload lengths from the counts, not a list", () => {
    const { trace } = traceOnClock();
    for (const [sequence, bytes] of [1, 1, 80, 90, 100].entries()) {
      trace.packet(sequence, undefined, bytes);
    }
    expect(trace.finish().payloadBytes).toMatchObject({
      count: 5,
      belowMinimum: 2,
      min: 1,
      median: 80,
      max: 100,
      histogram: { "<=1": 2, "<=128": 3 },
    });
  });

  it("closes a short run unresumed when the reply ends inside it", () => {
    const { time, trace } = traceOnClock();
    time.now += 40;
    trace.decoded("short");
    trace.decoded("short");
    expect(trace.finish().shortPackets.runs.entries).toEqual([
      { atMs: 40, packets: 2, resumedAtMs: null },
    ]);
  });

  it("starts a dry stretch where the written audio would have run out, not at the late check", () => {
    const { time, trace } = traceOnClock();
    trace.written(100);
    time.now += 10;
    trace.queued(90);
    time.now += 200;
    trace.queued(0);
    time.now += 50;
    trace.written(20);
    expect(trace.finish().dryPeriods.entries).toEqual([{ atMs: 100, durationMs: 160 }]);
  });
});

describe("the order of a call's packets", () => {
  const frame = OPUS_FRAME_SAMPLES;

  it("sees a timestamp that moved more than a frame from what the sequence implies", () => {
    const order = new PacketOrder();
    order.observe(10, 0);
    expect(order.observe(11, frame)).toEqual({
      order: "next",
      missing: 0,
      timestampJumpFrames: null,
    });
    expect(order.observe(12, frame * 2 + frame * 3)).toMatchObject({ timestampJumpFrames: 3 });
  });

  it("does not take a skipped packet for a timestamp jump", () => {
    const order = new PacketOrder();
    order.observe(10, 0);
    expect(order.observe(13, frame * 3)).toEqual({
      order: "next",
      missing: 2,
      timestampJumpFrames: null,
    });
  });

  it("follows both counters across their wrap", () => {
    const order = new PacketOrder();
    order.observe(0xffff, 0xffff_ffff - frame + 1);
    expect(order.observe(0x1_0000, 0)).toEqual({
      order: "next",
      missing: 0,
      timestampJumpFrames: null,
    });
  });

  it("places a packet behind the newest, however late, as behind", () => {
    const order = new PacketOrder();
    order.observe(5, undefined);
    order.observe(6, undefined);
    expect(order.observe(5, undefined)).toEqual({ order: "behind" });
  });
});
