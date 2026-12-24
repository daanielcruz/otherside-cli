import {
  boolField,
  bytesField,
  doubleField,
  floatField,
  packedVarintField,
  stringField,
  varintField,
} from "../protobuf.ts";
import captured from "./captured-wire.json" with { type: "json" };

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
/** Field number, kind, the type a message or enum field names, and whether it repeats. */
type FieldShape = [number, string, string, boolean];

/**
 * `captured-wire.json` holds recorded exchanges with the voice service. Message order, field
 * presence and each message's length on the wire are as recorded; every text a person said,
 * was told or typed is synthetic English of the same byte length, and ids, paths, times and
 * figures are placeholders of the same encoded size.
 */
export interface CapturedMessage {
  /** The record's position in the recording it came from. */
  line: number;
  dir: "c2s" | "s2c";
  /** The message's length on the wire. */
  len: number;
  type: string;
  msg: JsonObject;
}

export interface CapturedEnd {
  line: number;
  dir: "c2s" | "s2c";
  end: "half-close" | "reset" | "trailers";
}

export interface CapturedStream {
  capture: "app" | "terminal";
  path: string;
  events: Array<CapturedMessage | CapturedEnd>;
}

const SCHEMA = captured.schema as unknown as Record<string, Record<string, FieldShape>>;
const ENUMS = captured.enums as unknown as Record<string, Record<string, number>>;
export const CAPTURED_STREAMS = captured.streams as unknown as CapturedStream[];

export function isMessage(event: CapturedMessage | CapturedEnd): event is CapturedMessage {
  return "msg" in event;
}

export function streamsOf(capture: CapturedStream["capture"], method: string): CapturedStream[] {
  return CAPTURED_STREAMS.filter(
    (stream) => stream.capture === capture && stream.path.endsWith(`/${method}`),
  );
}

export function messagesOf(stream: CapturedStream, dir: "c2s" | "s2c"): CapturedMessage[] {
  return stream.events.filter(isMessage).filter((event) => event.dir === dir);
}

function isObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalar(shape: FieldShape, value: Json): Buffer {
  const [number, kind, typeName] = shape;
  switch (kind) {
    case "message":
      return bytesField(number, encodeCaptured(typeName, value as JsonObject));
    case "bytes": {
      const blob = value as JsonObject;
      return bytesField(
        number,
        typeof blob.type === "string"
          ? encodeCaptured(blob.type, blob.value as JsonObject)
          : Buffer.alloc(Number(blob.bytes), 1),
      );
    }
    case "string":
      return stringField(number, String(value));
    case "bool":
      return boolField(number, value === true);
    case "double":
      return doubleField(number, Number(value));
    case "float":
      return floatField(number, Number(value));
    case "enum": {
      const enumNumber = ENUMS[typeName]?.[String(value)];
      if (enumNumber === undefined) throw new Error(`no number for ${typeName}.${String(value)}`);
      return varintField(number, enumNumber);
    }
    default:
      return Number(value) < 0
        ? signedVarintField(number, Number(value))
        : varintField(number, Number(value));
  }
}

/** A negative 32-bit value goes out sign-extended to ten bytes. */
function signedVarintField(number: number, value: number): Buffer {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.concat([varintField(number, 0).subarray(0, -1), Buffer.from(bytes)]);
}

/**
 * Encodes a captured message from its decoded form and the field table taken from the
 * service's own descriptors: an encoder independent of the product's, to check it against.
 * A binary field the capture kept only as a length is filled with that many bytes.
 */
export function encodeCaptured(typeName: string, value: JsonObject): Buffer {
  const shapes = SCHEMA[typeName] ?? {};
  const parts = Object.entries(value)
    .map(([name, fieldValue]) => {
      const shape = shapes[name];
      if (!shape) throw new Error(`${typeName} has no captured field ${name}`);
      return { shape, fieldValue };
    })
    .sort((left, right) => left.shape[0] - right.shape[0])
    .map(({ shape, fieldValue }) => {
      if (!shape[3] || !Array.isArray(fieldValue)) return scalar(shape, fieldValue);
      if (shape[1] === "uint32" || shape[1] === "enum") {
        const numbers = fieldValue.map((entry) =>
          shape[1] === "enum" ? (ENUMS[shape[2]]?.[String(entry)] ?? 0) : Number(entry),
        );
        return packedVarintField(shape[0], numbers);
      }
      return Buffer.concat(fieldValue.map((entry) => scalar(shape, entry)));
    });
  return Buffer.concat(parts);
}

export function encodeCapturedMessage(message: CapturedMessage): Buffer {
  return encodeCaptured(message.type, message.msg);
}

/** The value at a path of object keys, or undefined when a key is missing. */
export function at(value: Json | undefined, ...path: string[]): Json | undefined {
  let current = value;
  for (const key of path) {
    if (current === undefined || !isObject(current)) return undefined;
    current = current[key];
  }
  return current;
}

export type { Json, JsonObject };
