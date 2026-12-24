/** Largest RTP payload; a larger NAL unit travels as FU-A fragments (RFC 6184). */
export const MAX_RTP_PAYLOAD = 1100;
const VIDEO_CLOCK_PER_MICROSECOND = 90_000 / 1_000_000;
const RTP_TIMESTAMP_MODULUS = 0x1_0000_0000;
const FRAME_HEADER_BYTES = 12;
const MAX_ACCESS_UNIT_BYTES = 8 * 1024 * 1024;
const FU_A_TYPE = 28;
const FU_START = 0x80;
const FU_END = 0x40;
const NAL_TYPE_MASK = 0x1f;
const NAL_HEADER_FLAGS_MASK = 0xe0;
const IDR_SLICE = 5;
const MICROSECONDS_PER_SECOND = 1_000_000n;
const NTP_UNIX_OFFSET_SECONDS = 2_208_988_800n;

/** One encoded picture as the helper writes it: its capture wall clock and its Annex B bytes. */
export interface AccessUnit {
  captureMicros: bigint;
  bytes: Uint8Array;
}

export interface VideoPacket {
  payload: Uint8Array;
  marker: boolean;
}

/** Reassembles `[u32 length][u64 capture µs][access unit]` records from a byte stream. */
export function createAccessUnitReader(onUnit: (unit: AccessUnit) => void) {
  let pending: Uint8Array = new Uint8Array(0);

  function push(chunk: Uint8Array): void {
    pending = pending.length ? concat(pending, chunk) : chunk;
    while (pending.length >= FRAME_HEADER_BYTES) {
      const view = new DataView(pending.buffer, pending.byteOffset, pending.byteLength);
      const length = view.getUint32(0);
      if (length > MAX_ACCESS_UNIT_BYTES) throw new Error("Live screen frame is too large.");
      if (pending.length < FRAME_HEADER_BYTES + length) return;
      const captureMicros = view.getBigUint64(4);
      const bytes = pending.slice(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length);
      pending = pending.subarray(FRAME_HEADER_BYTES + length);
      onUnit({ captureMicros, bytes });
    }
  }

  return { push };
}

function concat(first: Uint8Array, second: Uint8Array): Uint8Array {
  const joined = new Uint8Array(first.length + second.length);
  joined.set(first);
  joined.set(second, first.length);
  return joined;
}

/** The NAL units of an Annex B access unit, without their 3- or 4-byte start codes. */
export function nalUnits(accessUnit: Uint8Array): Uint8Array[] {
  const starts: { code: number; payload: number }[] = [];
  for (let index = 0; index + 2 < accessUnit.length; index++) {
    if (accessUnit[index] !== 0 || accessUnit[index + 1] !== 0 || accessUnit[index + 2] !== 1)
      continue;
    const code = index > 0 && accessUnit[index - 1] === 0 ? index - 1 : index;
    starts.push({ code, payload: index + 3 });
    index += 2;
  }
  return starts
    .map(({ payload }, position) =>
      accessUnit.subarray(payload, starts[position + 1]?.code ?? accessUnit.length),
    )
    .filter((unit) => unit.length > 0);
}

/** RTP payloads of one NAL unit: whole when it fits, else FU-A fragments. */
export function packetizeNalUnit(unit: Uint8Array, maxPayload = MAX_RTP_PAYLOAD): Uint8Array[] {
  if (unit.length <= maxPayload) return [unit];
  const header = unit[0] ?? 0;
  const indicator = (header & NAL_HEADER_FLAGS_MASK) | FU_A_TYPE;
  const type = header & NAL_TYPE_MASK;
  const fragmentBytes = maxPayload - 2;
  const fragments: Uint8Array[] = [];
  for (let offset = 1; offset < unit.length; offset += fragmentBytes) {
    const end = Math.min(offset + fragmentBytes, unit.length);
    const flags = (offset === 1 ? FU_START : 0) | (end === unit.length ? FU_END : 0);
    const fragment = new Uint8Array(2 + end - offset);
    fragment[0] = indicator;
    fragment[1] = flags | type;
    fragment.set(unit.subarray(offset, end), 2);
    fragments.push(fragment);
  }
  return fragments;
}

/** The packets of one access unit; the marker bit closes the picture. */
export function packetizeAccessUnit(accessUnit: Uint8Array): VideoPacket[] {
  const payloads = nalUnits(accessUnit).flatMap((unit) => packetizeNalUnit(unit));
  return payloads.map((payload, index) => ({ payload, marker: index === payloads.length - 1 }));
}

export function isKeyFrame(accessUnit: Uint8Array): boolean {
  return nalUnits(accessUnit).some((unit) => ((unit[0] ?? 0) & NAL_TYPE_MASK) === IDR_SLICE);
}

/** The 90 kHz RTP timestamp of a capture instant, counted from the stream's first capture. */
export function videoTimestamp(captureMicros: bigint, originMicros: bigint): number {
  const ticks = Math.round(Number(captureMicros - originMicros) * VIDEO_CLOCK_PER_MICROSECOND);
  return ((ticks % RTP_TIMESTAMP_MODULUS) + RTP_TIMESTAMP_MODULUS) % RTP_TIMESTAMP_MODULUS;
}

/** A Unix wall clock in microseconds as a 64-bit NTP timestamp (32.32 fixed point since 1900). */
export function ntpFromMicros(micros: bigint): bigint {
  const seconds = micros / MICROSECONDS_PER_SECOND + NTP_UNIX_OFFSET_SECONDS;
  const fraction = ((micros % MICROSECONDS_PER_SECOND) << 32n) / MICROSECONDS_PER_SECOND;
  return (seconds << 32n) | fraction;
}
