const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_BYTES = 2;
const WIRE_FIXED32 = 5;
const UINT32_RANGE = 0x1_0000_0000;

function varint(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`protobuf varint out of range: ${value}`);
  }
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining % 0x80) | 0x80);
    remaining = Math.floor(remaining / 0x80);
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
}

function key(field: number, wire: number): Buffer {
  return varint(field * 8 + wire);
}

export function varintField(field: number, value: number): Buffer {
  return Buffer.concat([key(field, WIRE_VARINT), varint(value)]);
}

export function boolField(field: number, value: boolean): Buffer {
  return varintField(field, value ? 1 : 0);
}

export function bytesField(field: number, value: Uint8Array): Buffer {
  return Buffer.concat([key(field, WIRE_BYTES), varint(value.length), value]);
}

export function stringField(field: number, value: string): Buffer {
  return bytesField(field, Buffer.from(value, "utf8"));
}

export function doubleField(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return Buffer.concat([key(field, WIRE_FIXED64), bytes]);
}

export function floatField(field: number, value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatLE(value);
  return Buffer.concat([key(field, WIRE_FIXED32), bytes]);
}

/** Repeated varints in one length-delimited field. */
export function packedVarintField(field: number, values: readonly number[]): Buffer {
  return bytesField(field, Buffer.concat(values.map(varint)));
}

/** A nested message from its already encoded fields, in field-number order. */
export function messageField(field: number, parts: readonly Buffer[]): Buffer {
  return bytesField(field, Buffer.concat(parts));
}

export interface ProtoField {
  number: number;
  /** A varint's value; exact up to 2^53. */
  value: number;
  /** A varint's low 32 bits, which is all a signed 32-bit field needs. */
  low: number;
  /** A length-delimited or fixed-width field's bytes. */
  bytes: Buffer | null;
}

function readVarint(buffer: Buffer, start: number): { value: number; low: number; next: number } {
  let low = 0;
  let high = 0;
  let cursor = start;
  for (let shift = 0; shift < 70; shift += 7) {
    const byte = buffer[cursor];
    if (byte === undefined) break;
    cursor += 1;
    const bits = byte & 0x7f;
    if (shift < 28) low |= bits << shift;
    else if (shift === 28) {
      low |= (bits & 0x0f) << 28;
      high |= bits >> 4;
    } else high |= bits << (shift - 32);
    if ((byte & 0x80) === 0) {
      return { value: (high >>> 0) * UINT32_RANGE + (low >>> 0), low: low >>> 0, next: cursor };
    }
  }
  throw new Error("invalid protobuf varint");
}

/** Every field of one message, in wire order. A field the caller does not name is simply not read. */
export function readFields(buffer: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    offset = tag.next;
    const number = Math.floor(tag.value / 8);
    const wire = tag.value % 8;
    if (wire === WIRE_VARINT) {
      const read = readVarint(buffer, offset);
      fields.push({ number, value: read.value, low: read.low, bytes: null });
      offset = read.next;
      continue;
    }
    let length: number;
    if (wire === WIRE_BYTES) {
      const read = readVarint(buffer, offset);
      offset = read.next;
      length = read.value;
    } else if (wire === WIRE_FIXED64) length = 8;
    else if (wire === WIRE_FIXED32) length = 4;
    else throw new Error(`unsupported protobuf wire type ${wire}`);
    const end = offset + length;
    if (end > buffer.length) throw new Error("truncated protobuf field");
    fields.push({ number, value: 0, low: 0, bytes: buffer.subarray(offset, end) });
    offset = end;
  }
  return fields;
}

export function int32Of(field: ProtoField | undefined): number {
  return field ? field.low | 0 : 0;
}

export function numberOf(field: ProtoField | undefined): number {
  return field?.value ?? 0;
}

export function boolOf(field: ProtoField | undefined): boolean {
  return field !== undefined && field.value !== 0;
}

export function textOf(field: ProtoField | undefined): string {
  return field?.bytes?.toString("utf8") ?? "";
}

export function floatOf(field: ProtoField | undefined): number {
  return field?.bytes?.length === 4 ? field.bytes.readFloatLE() : 0;
}

export function doubleOf(field: ProtoField | undefined): number {
  return field?.bytes?.length === 8 ? field.bytes.readDoubleLE() : 0;
}

/** The last occurrence wins, as the encoding defines for a field sent twice. */
export function fieldOf(fields: readonly ProtoField[], number: number): ProtoField | undefined {
  return fields.findLast((field) => field.number === number);
}

export function fieldsOf(fields: readonly ProtoField[], number: number): ProtoField[] {
  return fields.filter((field) => field.number === number);
}

/** The fields of a nested message; an absent one reads as empty. */
export function nestedFields(fields: readonly ProtoField[], number: number): ProtoField[] {
  const bytes = fieldOf(fields, number)?.bytes;
  return bytes ? readFields(bytes) : [];
}
