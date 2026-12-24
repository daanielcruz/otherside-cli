import { stripSystemReminderWrapper } from "@/harness/composer/reminder-wrapper.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";

type TextBlock = Extract<ContentBlock, { type: "text" }>;
const PROMPT_SUBMIT_CONTEXT = "prompt_submit_context";

export function promptSubmitContextBlock(context: readonly string[]): TextBlock {
  return {
    type: "text",
    text: `<system-reminder>\nUserPromptSubmit hook additional context: ${context.join("\n")}\n</system-reminder>`,
    reminder_type: PROMPT_SUBMIT_CONTEXT,
  };
}

export function withHookContext(
  blocks: ContentBlock[],
  additionalContext: readonly string[],
): ContentBlock[] {
  if (additionalContext.length === 0) return blocks;
  return [...blocks, promptSubmitContextBlock(additionalContext)];
}

export function isPromptSubmitContext(block: ContentBlock): boolean {
  return block.type === "text" && block.reminder_type === PROMPT_SUBMIT_CONTEXT;
}

/** Hook attachments follow the user messages they screened, in one system message. */
export function projectPromptSubmitContexts(messages: Message[]): Message[] {
  return messages.flatMap((message) => {
    if (message.role !== "user") return [message];
    const contexts = message.content.flatMap((block) =>
      block.type === "text" && isPromptSubmitContext(block) ? [block] : [],
    );
    if (contexts.length === 0) return [message];
    const content = message.content.filter((block) => !isPromptSubmitContext(block));
    const projected: Message[] = content.length > 0 ? [{ ...message, content }] : [];
    projected.push({
      role: "system",
      content: [
        {
          type: "text",
          text: contexts.map((block) => stripSystemReminderWrapper(block.text)).join("\n\n"),
          reminder_type: PROMPT_SUBMIT_CONTEXT,
        },
      ],
    });
    return projected;
  });
}
