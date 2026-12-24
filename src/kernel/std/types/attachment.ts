import type { ImageMediaType } from "@/kernel/std/types/image.ts";

/**
 * A file the companion app attached to a message, as the remote channel sends it.
 */
export interface MessageAttachment {
  name: string;
  mimeType: string;
  /** The file's bytes, base64, with no `data:` prefix. */
  base64: string;
  size?: number;
}

const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function isImageMediaType(value: string): value is ImageMediaType {
  return IMAGE_MEDIA_TYPES.has(value);
}

/** One attachment from untrusted input, or null when a field is missing or mistyped. */
export function parseMessageAttachment(value: unknown): MessageAttachment | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.name !== "string" ||
    typeof record.mimeType !== "string" ||
    typeof record.base64 !== "string"
  ) {
    return null;
  }
  return {
    name: record.name,
    mimeType: record.mimeType,
    base64: record.base64,
    ...(typeof record.size === "number" ? { size: record.size } : {}),
  };
}
