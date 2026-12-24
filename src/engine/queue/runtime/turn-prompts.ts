import { userContentParts } from "@/engine/queue/runtime/user-content-seam.ts";
import { promptSubmitContextBlock } from "@/harness/reminders/prompt-submit-context.ts";
import { voiceMidTurnNotice } from "@/harness/routines/voice-conversation/index.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

export function currentLocalISODate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function queuedInputParts(messages: readonly DrainedQueuedMessage[]): ContentBlock[][] {
  return userContentParts(
    messages.map((message) => {
      const wrapped = `The user sent a new message while you were working:\n${message.text}\n\nThis is how otherside surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.`;
      const text = message.fromVoice
        ? `${wrapped}\n\n${voiceMidTurnNotice({ callerMayNotKnow: message.callerMayNotKnow === true })}`
        : wrapped;
      const blocks: ContentBlock[] = [
        { type: "text", text },
        ...message.blocks.filter((block) => block.type !== "text"),
      ];
      if (message.hookContext?.length) {
        blocks.push(promptSubmitContextBlock(message.hookContext));
      }
      return blocks;
    }),
  );
}

export function queuedInputBlocks(messages: readonly DrainedQueuedMessage[]): ContentBlock[] {
  return queuedInputParts(messages).flat();
}
