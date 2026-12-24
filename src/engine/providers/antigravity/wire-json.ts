import { CLI_CHANGELIST } from "./fingerprint.ts";

/** The separator between two members or two elements: an odd build writes a space after the comma. */
export function memberSeparatorFor(changelist: string): string {
  return BigInt(changelist) % 2n === 1n ? ", " : ",";
}

const MEMBER_SEPARATOR = memberSeparatorFor(CLI_CHANGELIST);

function writeValue(value: unknown, separator: string): string | undefined {
  if (value !== null && typeof value === "object") return writeJson(value, separator);
  return JSON.stringify(value);
}

/** JSON as `JSON.stringify` writes it, with `separator` between members and between elements. */
export function writeJson(value: object, separator: string): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => writeValue(item, separator) ?? "null").join(separator)}]`;
  }
  const members = Object.entries(value).flatMap(([key, item]) => {
    const text = writeValue(item, separator);
    return text === undefined ? [] : [`${JSON.stringify(key)}:${text}`];
  });
  return `{${members.join(separator)}}`;
}

/** A request body as the declared build writes it. */
export function encodeRequestBody(body: Record<string, unknown>): string {
  return writeJson(body, MEMBER_SEPARATOR);
}
