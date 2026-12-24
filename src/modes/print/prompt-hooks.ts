import { withHookContext } from "@/harness/reminders/prompt-submit-context.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { screenUserPrompt } from "@/kernel/hooks/prompt-screening.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

/** A print prompt after its UserPromptSubmit hooks ran: the turn input it opens, or the block. */
export type ScreenedPrintPrompt =
  | { blocked: false; input: ContentBlock[] }
  | { blocked: true; reason: string };

/**
 * Runs the prompt's UserPromptSubmit hooks before anything reaches the model.
 * A block and every warning are reported on stderr; after a warning the prompt
 * is still sent, and hook context follows the prompt in its turn input.
 */
export async function screenPrintPrompt(
  config: UserConfig,
  prompt: string,
): Promise<ScreenedPrintPrompt> {
  const screening = await screenUserPrompt(config, prompt);
  for (const warning of screening.warnings) process.stderr.write(`${warning}\n`);
  if (screening.blocked) {
    process.stderr.write(`prompt blocked by hook: ${screening.reason}\n`);
    return { blocked: true, reason: screening.reason };
  }
  return {
    blocked: false,
    input: withHookContext([{ type: "text", text: prompt }], screening.additionalContext),
  };
}
