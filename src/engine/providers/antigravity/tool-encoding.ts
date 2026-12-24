import { isRecord } from "@/kernel/std/value-guards.ts";

// A schema node's keys go out in the order the service's schema message declares them.
const SCHEMA_KEY_ORDER = [
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "default",
  "items",
  "minItems",
  "maxItems",
  "enum",
  "properties",
  "propertyOrdering",
  "required",
  "minProperties",
  "maxProperties",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "example",
  "oneOf",
  "anyOf",
  "allOf",
] as const;

function schemaKeyRank(key: string): number {
  const rank = (SCHEMA_KEY_ORDER as readonly string[]).indexOf(key);
  return rank < 0 ? SCHEMA_KEY_ORDER.length : rank;
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function sortedEntries(record: Record<string, unknown>): [string, unknown][] {
  return Object.entries(record).sort(([a], [b]) => compareUtf8(a, b));
}

/** A free-form value with the keys of every object in it sorted by their UTF-8 bytes. */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!isRecord(value)) return value;
  return Object.fromEntries(sortedEntries(value).map(([key, item]) => [key, sortKeysDeep(item)]));
}

// Counts are 64-bit integers in the schema message, written as decimal strings.
const COUNT_KEYS: ReadonlySet<string> = new Set([
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
]);

function encodeSchemaField(key: string, value: unknown): unknown {
  if (COUNT_KEYS.has(key)) return typeof value === "number" ? String(value) : value;
  switch (key) {
    case "type":
      return typeof value === "string" ? value.toUpperCase() : value;
    case "properties":
      return isRecord(value)
        ? Object.fromEntries(
            sortedEntries(value).map(([name, schema]) => [name, encodeToolSchema(schema)]),
          )
        : value;
    case "items":
      return Array.isArray(value) ? value.map(encodeToolSchema) : encodeToolSchema(value);
    case "oneOf":
    case "anyOf":
    case "allOf":
      return Array.isArray(value) ? value.map(encodeToolSchema) : value;
    case "default":
    case "example":
      return sortKeysDeep(value);
    default:
      return value;
  }
}

/**
 * A tool's parameter schema as the service's schema message: type names in upper
 * case, keys in the message's order, properties sorted by name, at every depth.
 */
export function encodeToolSchema(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .sort(([a], [b]) => schemaKeyRank(a) - schemaKeyRank(b))
      .map(([key, value]) => [key, encodeSchemaField(key, value)]),
  );
}

function encodePart(part: unknown): unknown {
  if (!isRecord(part)) return part;
  const { functionCall, functionResponse } = part;
  if (isRecord(functionCall) && "args" in functionCall) {
    return { ...part, functionCall: { ...functionCall, args: sortKeysDeep(functionCall.args) } };
  }
  if (isRecord(functionResponse) && "response" in functionResponse) {
    return {
      ...part,
      functionResponse: { ...functionResponse, response: sortKeysDeep(functionResponse.response) },
    };
  }
  return part;
}

/** Contents with every function call's arguments and every tool result's response sorted by key. */
export function sortToolPayloads(contents: unknown): unknown {
  if (!Array.isArray(contents)) return contents;
  return contents.map((content) =>
    isRecord(content) && Array.isArray(content.parts)
      ? { ...content, parts: content.parts.map(encodePart) }
      : content,
  );
}
