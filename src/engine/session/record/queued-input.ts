import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { isRecord, nonNegativeFiniteOrUndefined } from "@/kernel/std/value-guards.ts";
import type { InjectionQueuedRecord } from "./schema.ts";

function parseBlock(value: unknown): ContentBlock | null {
  if (!isRecord(value)) return null;
  if (value.type === "text" && typeof value.text === "string") {
    return { type: "text", text: value.text };
  }
  if (value.type !== "image" || !isRecord(value.source)) return null;
  const source = value.source;
  if (source.type !== "base64" || typeof source.data !== "string") return null;
  const mediaType = source.media_type;
  if (
    mediaType !== "image/png" &&
    mediaType !== "image/jpeg" &&
    mediaType !== "image/gif" &&
    mediaType !== "image/webp"
  )
    return null;
  const dimensions = isRecord(value.dimensions) ? value.dimensions : {};
  const parsedDimensions: import("@/kernel/std/types/image.ts").ImageDimensions = {};
  for (const key of ["originalWidth", "originalHeight", "displayWidth", "displayHeight"] as const) {
    const dimension = nonNegativeFiniteOrUndefined(dimensions[key]);
    if (dimension !== undefined) parsedDimensions[key] = dimension;
  }
  return {
    type: "image",
    source: { type: "base64", data: source.data, media_type: mediaType },
    ...(Object.keys(parsedDimensions).length > 0 ? { dimensions: parsedDimensions } : {}),
  };
}

export function parseQueuedInput(value: unknown): InjectionQueuedRecord | null {
  if (
    !isRecord(value) ||
    value.type !== "injection_queued" ||
    typeof value.text !== "string" ||
    typeof value.ts !== "string"
  )
    return null;
  const blocks = Array.isArray(value.blocks)
    ? value.blocks.flatMap((block: unknown) => {
        const parsed = parseBlock(block);
        return parsed ? [parsed] : [];
      })
    : undefined;
  const pastedImages = Array.isArray(value.pastedImages)
    ? value.pastedImages.flatMap((image: unknown) => {
        if (
          !isRecord(image) ||
          typeof image.id !== "number" ||
          typeof image.data !== "string" ||
          typeof image.mediaType !== "string"
        )
          return [];
        return [
          {
            id: image.id,
            data: image.data,
            mediaType: image.mediaType,
            ...(typeof image.localPath === "string" ? { localPath: image.localPath } : {}),
          },
        ];
      })
    : undefined;
  return {
    type: "injection_queued",
    ts: value.ts,
    text: value.text,
    ...(typeof value.source === "string" ? { source: value.source } : {}),
    ...(typeof value.queueId === "string" ? { queueId: value.queueId } : {}),
    ...(typeof value.originalText === "string" ? { originalText: value.originalText } : {}),
    ...(blocks ? { blocks } : {}),
    ...(pastedImages ? { pastedImages } : {}),
    ...(value.remotePayload !== undefined ? { remotePayload: value.remotePayload } : {}),
  };
}
