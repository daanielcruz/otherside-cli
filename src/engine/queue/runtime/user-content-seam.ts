import { isPromptSubmitContext } from "@/harness/reminders/prompt-submit-context.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

/**
 * User content sent as several messages in a row, joined into one: where text meets text, the earlier text
 * gains a line break, so two prompts never run together as one line. The blocks
 * stay separate, and the break goes on the earlier side so no block's opening changes.
 */
export function userContentParts(parts: readonly (readonly ContentBlock[])[]): ContentBlock[][] {
  const visible = parts.map((part) => part.filter((block) => !isPromptSubmitContext(block)));
  return parts.map((part, index) => {
    const last = visible[index]?.at(-1);
    const next = visible.slice(index + 1).find((candidate) => candidate.length > 0)?.[0];
    if (last?.type !== "text" || next?.type !== "text") return [...part];
    return part.map((block) => (block === last ? { ...last, text: `${last.text}\n` } : block));
  });
}
