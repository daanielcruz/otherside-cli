import type { Message } from "@/kernel/std/types/message.ts";

/** The inputs of every call to `toolName` in the conversation whose result came back without error. */
export function answeredCallInputs(messages: readonly Message[], toolName: string): unknown[] {
  const answered = new Set<string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_result" && block.is_error !== true) answered.add(block.tool_use_id);
    }
  }
  return messages.flatMap((message) =>
    message.content.flatMap((block) =>
      block.type === "tool_use" && block.name === toolName && answered.has(block.id)
        ? [block.input]
        : [],
    ),
  );
}

/** A string field of a call's input, trimmed; empty when the input has none. */
export function inputText(input: unknown, field: string): string {
  if (typeof input !== "object" || input === null) return "";
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" ? value.trim() : "";
}
