import { isRecord } from "@/kernel/std/value-guards.ts";

interface TypedMessage extends Record<string, unknown> {
  type: string;
}

export function isTypedMessage(value: unknown): value is TypedMessage {
  return isRecord(value) && typeof value.type === "string";
}

export function parseVoiceFrame(text: string): TypedMessage | null {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    return null;
  }
  return isTypedMessage(frame) ? frame : null;
}
