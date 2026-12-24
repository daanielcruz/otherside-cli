// A string needs JSON escapes when it holds a quote, a backslash, or a control
// character; a lone surrogate is escaped too, which `isWellFormed` rules out.
const NEEDS_ESCAPE = /["\\\u0000-\u001f]/;
const JSON_NULL_BYTES = "null".length;

// The runtime serializes raw JSON values, which the bundled JSON typing does not declare yet.
const { isRawJSON } = JSON as JSON & {
  isRawJSON?: (value: unknown) => value is { rawJSON: string };
};

function quotedBytes(text: string): number {
  if (NEEDS_ESCAPE.test(text) || !text.isWellFormed()) {
    return Buffer.byteLength(JSON.stringify(text), "utf8");
  }
  return Buffer.byteLength(text, "utf8") + 2;
}

function withToJson(value: unknown, key: string): unknown {
  const holdsMethods =
    (typeof value === "object" && value !== null) ||
    typeof value === "function" ||
    typeof value === "bigint";
  if (!holdsMethods) return value;
  const toJSON: unknown = Reflect.get(Object(value), "toJSON", value);
  return typeof toJSON === "function" ? toJSON.call(value, key) : value;
}

function unboxed(value: unknown): unknown {
  if (value instanceof Number) return Number(value);
  if (value instanceof String) return String(value);
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
  if (value instanceof BigInt) return BigInt.prototype.valueOf.call(value);
  return value;
}

function enter(value: object, ancestors: Set<object>): void {
  if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
  ancestors.add(value);
}

function arrayBytes(items: readonly unknown[], ancestors: Set<object>): number {
  enter(items, ancestors);
  const length = items.length;
  let bytes = 2 + Math.max(0, length - 1);
  for (let index = 0; index < length; index++) {
    bytes += valueBytes(items[index], String(index), ancestors) ?? JSON_NULL_BYTES;
  }
  ancestors.delete(items);
  return bytes;
}

function objectBytes(record: object, ancestors: Set<object>): number {
  enter(record, ancestors);
  let bytes = 2;
  let members = 0;
  for (const key of Object.keys(record)) {
    const memberBytes = valueBytes(Reflect.get(record, key), key, ancestors);
    if (memberBytes === undefined) continue;
    bytes += quotedBytes(key) + 1 + memberBytes;
    members++;
  }
  ancestors.delete(record);
  return bytes + Math.max(0, members - 1);
}

function valueBytes(held: unknown, key: string, ancestors: Set<object>): number | undefined {
  const value = unboxed(withToJson(held, key));
  if (value === null) return JSON_NULL_BYTES;
  if (isRawJSON?.(value)) return Buffer.byteLength(value.rawJSON, "utf8");
  switch (typeof value) {
    case "string":
      return quotedBytes(value);
    case "number":
      return Number.isFinite(value) ? String(value).length : JSON_NULL_BYTES;
    case "boolean":
      return String(value).length;
    case "bigint":
      throw new TypeError("BigInt value can't be serialized in JSON");
    case "object":
      return Array.isArray(value) ? arrayBytes(value, ancestors) : objectBytes(value, ancestors);
    default:
      return undefined;
  }
}

/**
 * The UTF-8 size of `JSON.stringify(value)`, measured without building the
 * text: undefined where it returns undefined, and throwing where it throws.
 */
export function jsonByteLength(value: unknown): number | undefined {
  return valueBytes(value, "", new Set());
}
