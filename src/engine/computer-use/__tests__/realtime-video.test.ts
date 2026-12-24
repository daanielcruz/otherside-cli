import { describe, expect, test } from "bun:test";
import {
  type AccessUnit,
  createAccessUnitReader,
  isKeyFrame,
  MAX_RTP_PAYLOAD,
  nalUnits,
  ntpFromMicros,
  packetizeAccessUnit,
  packetizeNalUnit,
  videoTimestamp,
} from "../realtime-video.ts";

const sps = Uint8Array.of(0x67, 0x42, 0xe0, 0x1f);
const pps = Uint8Array.of(0x68, 0xce, 0x3c, 0x80);
function idr(length: number): Uint8Array {
  const unit = new Uint8Array(length).fill(0xab);
  unit[0] = 0x65;
  return unit;
}
function annexB(...units: Uint8Array[]): Uint8Array {
  const parts = units.flatMap((unit, index) => [
    index === 0 ? Uint8Array.of(0, 0, 0, 1) : Uint8Array.of(0, 0, 1),
    unit,
  ]);
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}
function record(captureMicros: bigint, bytes: Uint8Array): Uint8Array {
  const framed = new Uint8Array(12 + bytes.length);
  const view = new DataView(framed.buffer);
  view.setUint32(0, bytes.length);
  view.setBigUint64(4, captureMicros);
  framed.set(bytes, 12);
  return framed;
}

describe("access unit reader", () => {
  test("reassembles a record split across chunks", () => {
    const units: AccessUnit[] = [];
    const reader = createAccessUnitReader((unit) => units.push(unit));
    const framed = record(1_234_567n, Uint8Array.of(1, 2, 3, 4, 5));
    reader.push(framed.subarray(0, 7));
    reader.push(framed.subarray(7));
    expect(units).toEqual([{ captureMicros: 1_234_567n, bytes: Uint8Array.of(1, 2, 3, 4, 5) }]);
  });

  test("reads two records delivered in one chunk", () => {
    const units: AccessUnit[] = [];
    const reader = createAccessUnitReader((unit) => units.push(unit));
    const first = record(1n, Uint8Array.of(9));
    const second = record(2n, Uint8Array.of(8, 7));
    const joined = new Uint8Array(first.length + second.length);
    joined.set(first);
    joined.set(second, first.length);
    reader.push(joined);
    expect(units.map(({ captureMicros }) => captureMicros)).toEqual([1n, 2n]);
  });
});

describe("Annex B splitting", () => {
  test("strips 3- and 4-byte start codes", () => {
    expect(nalUnits(annexB(sps, pps, idr(10)))).toEqual([sps, pps, idr(10)]);
  });

  test("an IDR slice marks a key frame", () => {
    expect(isKeyFrame(annexB(sps, pps, idr(10)))).toBe(true);
    expect(isKeyFrame(annexB(Uint8Array.of(0x41, 1, 2)))).toBe(false);
  });
});

describe("packetizer", () => {
  test("a small NAL unit travels whole", () => {
    expect(packetizeNalUnit(sps)).toEqual([sps]);
  });

  test("a large NAL unit becomes FU-A fragments with start and end bits", () => {
    const unit = idr(3000);
    const fragments = packetizeNalUnit(unit);
    expect(fragments.length).toBe(3);
    expect(fragments.every((fragment) => fragment.length <= MAX_RTP_PAYLOAD)).toBe(true);
    expect(fragments.map((fragment) => fragment[0])).toEqual([0x7c, 0x7c, 0x7c]);
    expect(fragments.map((fragment) => fragment[1])).toEqual([0x85, 0x05, 0x45]);
    const body = fragments.flatMap((fragment) => [...fragment.subarray(2)]);
    expect([0x65, ...body]).toEqual([...unit]);
  });

  test("only the last packet of a picture carries the marker", () => {
    const packets = packetizeAccessUnit(annexB(sps, pps, idr(2500)));
    expect(packets.map(({ marker }) => marker)).toEqual([false, false, false, false, true]);
  });
});

describe("clocks", () => {
  test("RTP timestamps count 90 kHz from the first capture", () => {
    expect(videoTimestamp(1_000_000n, 1_000_000n)).toBe(0);
    expect(videoTimestamp(1_100_000n, 1_000_000n)).toBe(9000);
  });

  test("RTP timestamps wrap at 32 bits", () => {
    const wrap = (2n ** 32n * 1_000_000n) / 90_000n;
    expect(videoTimestamp(wrap + 100_000n, 0n)).toBe(9000);
  });

  test("NTP time has 1900 seconds and a binary fraction", () => {
    const ntp = ntpFromMicros(1_500_000n);
    expect(ntp >> 32n).toBe(2_208_988_801n);
    expect(ntp & 0xffff_ffffn).toBe(2n ** 31n);
  });
});
