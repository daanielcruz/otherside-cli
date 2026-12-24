export function truncateEllipsis(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 1) return value.slice(0, max);
  return `${value.slice(0, max - 1)}…`;
}

/** Long text becomes a prefix plus a count of the hidden characters; a surrogate pair is never split. */
export function clipWithCount(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const end = isHighSurrogate(text.charCodeAt(maxChars - 1)) ? maxChars - 1 : maxChars;
  return `${text.slice(0, end)}… [+${text.length - end} chars]`;
}

/** A surrogate standing without its partner: no encoding can carry it. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Text cut to at most `maxUnits` UTF-16 units, ending in `…` when cut. A lone
 * surrogate is dropped and a pair is never split, so the result is always
 * well-formed.
 */
export function clipWellFormed(text: string, maxUnits: number): string {
  const whole = text.replace(LONE_SURROGATE, "");
  if (whole.length <= maxUnits) return whole;
  const end = isHighSurrogate(whole.charCodeAt(maxUnits - 1)) ? maxUnits - 1 : maxUnits;
  return `${whole.slice(0, end)}…`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function truncateBytesAnnotated(text: string, maxBytes: number): string {
  if (text.length <= maxBytes) return text.trimEnd();
  return `${text.slice(0, maxBytes).trimEnd()}\n[... truncated ${text.length - maxBytes} bytes ...]`;
}

export function capitalize(value: string): string {
  if (value.length === 0) return value;
  return `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
}

export function capUtf8ToBytes(content: string, maxBytes: number): string | Buffer {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) return content;
  return Buffer.from(content, "utf8").subarray(0, maxBytes);
}
