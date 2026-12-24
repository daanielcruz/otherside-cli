import { describe, expect, it } from "bun:test";
import { JitterBuffer } from "@/engine/voice/conversation/jitter.ts";

function packet(sequence: number): Uint8Array {
  return Uint8Array.of(sequence & 0xff, sequence >> 8);
}

function drain(buffer: JitterBuffer): Array<number | null> {
  const out: Array<number | null> = [];
  for (let due = buffer.pop(); due !== undefined; due = buffer.pop()) {
    out.push(due === null ? null : (due[0] ?? 0) | ((due[1] ?? 0) << 8));
  }
  return out;
}

describe("conversation jitter buffer", () => {
  it("holds playout until three packets are buffered", () => {
    const buffer = new JitterBuffer(3);
    buffer.push(10, packet(10));
    buffer.push(11, packet(11));
    expect(drain(buffer)).toEqual([]);
    buffer.push(12, packet(12));
    expect(drain(buffer)).toEqual([10, 11, 12]);
  });

  it("puts reordered packets back in order, including the first ones", () => {
    const buffer = new JitterBuffer(3);
    const played: Array<number | null> = [];
    for (const sequence of [101, 100, 103, 102, 105, 104, 106]) {
      buffer.push(sequence, packet(sequence));
      played.push(...drain(buffer));
    }
    expect(played).toEqual([100, 101, 102, 103, 104, 105, 106]);
    expect(buffer.counts()).toEqual({ late: 0, duplicate: 0, lost: 0, skipped: 0 });
  });

  it("drops a packet that arrives after its turn and counts it late", () => {
    const buffer = new JitterBuffer(3);
    const played: Array<number | null> = [];
    for (const sequence of [1, 2, 3, 5, 6, 7]) {
      buffer.push(sequence, packet(sequence));
      played.push(...drain(buffer));
    }
    buffer.push(4, packet(4));
    played.push(...drain(buffer));
    expect(played).toEqual([1, 2, 3, null, 5, 6, 7]);
    expect(buffer.counts()).toEqual({ late: 1, duplicate: 0, lost: 1, skipped: 0 });
  });

  it("waits for a missing packet while fewer than three wait behind it", () => {
    const buffer = new JitterBuffer(3);
    const played: Array<number | null> = [];
    for (const sequence of [1, 2, 3, 5, 6]) {
      buffer.push(sequence, packet(sequence));
      played.push(...drain(buffer));
    }
    buffer.push(4, packet(4));
    played.push(...drain(buffer));
    expect(played).toEqual([1, 2, 3, 4, 5, 6]);
    expect(buffer.counts().lost).toBe(0);
  });

  it("drops duplicates and follows the sequence across its 16-bit wrap", () => {
    const buffer = new JitterBuffer(3);
    const played: Array<number | null> = [];
    for (const sequence of [65_534, 65_535, 65_535, 0, 1, 2]) {
      buffer.push(sequence, packet(sequence));
      played.push(...drain(buffer));
    }
    expect(played).toEqual([65_534, 65_535, 0, 1, 2]);
    expect(buffer.counts().duplicate).toBe(1);
  });

  it("starts over on a jump far ahead and after a clear", () => {
    const buffer = new JitterBuffer(3);
    for (const sequence of [1, 2, 3]) buffer.push(sequence, packet(sequence));
    drain(buffer);
    for (const sequence of [9_000, 9_001, 9_002]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([9_000 & 0xffff, 9_001, 9_002]);
    buffer.push(9_003, packet(9_003));
    buffer.clear();
    expect(buffer.held()).toBe(0);
    expect(drain(buffer)).toEqual([]);
  });

  it("hands over what waits behind a gap, in order, concealing it, and starts fresh", () => {
    const buffer = new JitterBuffer(3);
    for (const sequence of [1, 2, 4, 5]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([1, 2]);
    const held = buffer
      .drain()
      .map((payload) => (payload === null ? null : (payload[0] ?? 0) | ((payload[1] ?? 0) << 8)));
    expect(held).toEqual([null, 4, 5]);
    expect(buffer.counts().lost).toBe(1);
    expect(buffer.held()).toBe(0);
    for (const sequence of [900, 901, 902]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([900, 901, 902]);
  });
  it("conceals one missing packet in the held tail and skips a longer gap", () => {
    const buffer = new JitterBuffer(3, 5);
    for (const sequence of [10, 11, 13, 17]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([]);
    const held = buffer
      .drain()
      .map((payload) => (payload === null ? null : (payload[0] ?? 0) | ((payload[1] ?? 0) << 8)));
    expect(held).toEqual([10, 11, null, 13, 17]);
    expect(buffer.counts()).toEqual({ late: 0, duplicate: 0, lost: 1, skipped: 1 });
  });

  it("starts playout at its start depth and gives up a lost packet at its depth", () => {
    const buffer = new JitterBuffer(3, 5);
    for (const sequence of [0, 1, 2, 3]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([]);
    expect(buffer.isStarted()).toBe(false);
    buffer.push(4, packet(4));
    expect(drain(buffer)).toEqual([0, 1, 2, 3, 4]);
    expect(buffer.isStarted()).toBe(true);
    for (const sequence of [6, 7]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([]);
    buffer.push(8, packet(8));
    expect(drain(buffer)).toEqual([null, 6, 7, 8]);
  });

  it("updates reorder depth dynamically and rejects non-positive or fractional values", () => {
    const buffer = new JitterBuffer(3, 5);
    expect(buffer.depth).toBe(3);
    buffer.setDepth(5);
    expect(buffer.depth).toBe(5);
    expect(() => buffer.setDepth(0)).toThrow("positive");
    expect(() => buffer.setDepth(-1)).toThrow("positive");
    expect(() => buffer.setDepth(2.5)).toThrow("positive");
    for (const sequence of [0, 1, 2, 3, 4, 6, 7, 8, 9]) buffer.push(sequence, packet(sequence));
    expect(drain(buffer)).toEqual([0, 1, 2, 3, 4]);
    buffer.push(5, packet(5));
    expect(drain(buffer)).toEqual([5, 6, 7, 8, 9]);
    expect(buffer.counts().lost).toBe(0);
  });
});
