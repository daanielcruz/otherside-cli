import { stringifyForDisplay } from "@/kernel/std/text/json-display.ts";
import type { ImageDimensions, ImageMediaType } from "@/kernel/std/types/image.ts";
import { type ToolResultContentBlock, toolResultText } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** A stored result as a person reads it: its blocks as text, an image as a short label. */
export function readableResult(result: unknown): unknown {
  if (!Array.isArray(result) || result.length === 0) return result;
  if (result.every((block) => isRecord(block) && block.type === "tool_reference")) return result;
  return toolResultText(preserveResultBlocks(result));
}

/** The text written for display when a result carries one, or else the result itself. */
export function shownToolResult(record: { result?: unknown; toolUseResult?: unknown }): unknown {
  return typeof record.toolUseResult === "string"
    ? record.toolUseResult
    : readableResult(record.result);
}

export function preserveResultBlocks(result: unknown): string | ToolResultContentBlock[] {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    const blocks: ToolResultContentBlock[] = [];
    let valid = true;
    for (const item of result) {
      if (!item || typeof item !== "object") {
        valid = false;
        break;
      }
      const obj = item as Record<string, unknown>;
      if (obj.type === "text" && typeof obj.text === "string") {
        blocks.push({ type: "text", text: obj.text });
      } else if (obj.type === "tool_reference" && typeof obj.tool_name === "string") {
        blocks.push({ type: "tool_reference", tool_name: obj.tool_name });
      } else if (obj.type === "image" && obj.source && typeof obj.source === "object") {
        const src = obj.source as Record<string, unknown>;
        if (
          src.type === "base64" &&
          typeof src.media_type === "string" &&
          typeof src.data === "string" &&
          src.data.length > 0
        ) {
          blocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: src.media_type as ImageMediaType,
              data: src.data,
            },
            ...(obj.dimensions && typeof obj.dimensions === "object"
              ? { dimensions: obj.dimensions as ImageDimensions }
              : {}),
          });
        } else {
          valid = false;
          break;
        }
      } else if (obj.type === "pdf" && obj.source && typeof obj.source === "object") {
        const src = obj.source as Record<string, unknown>;
        if (
          src.type === "base64" &&
          src.media_type === "application/pdf" &&
          typeof src.data === "string" &&
          src.data.length > 0 &&
          typeof obj.filename === "string" &&
          (typeof obj.pageCount === "number" || obj.pageCount === null) &&
          typeof obj.bytes === "number"
        ) {
          blocks.push({
            type: "pdf",
            source: { type: "base64", media_type: "application/pdf", data: src.data },
            filename: obj.filename,
            pageCount: obj.pageCount,
            bytes: obj.bytes,
          });
        } else {
          valid = false;
          break;
        }
      } else {
        valid = false;
        break;
      }
    }
    if (valid && blocks.length > 0) return blocks;
  }
  return stringifyForDisplay(result);
}
