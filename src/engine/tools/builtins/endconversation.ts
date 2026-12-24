import type { ToolHandler } from "@/engine/tools/contract.ts";
import EndConversationSchema from "@/harness/tools/EndConversation/tool.json" with { type: "json" };
import { endConversationEnabled } from "@/kernel/config/end-conversation.ts";
import type { Message } from "@/kernel/std/types/message.ts";

const FORK_MESSAGE =
  "You are running as a background fork of the main conversation (for example memory consolidation), and this tool does nothing here: it can end neither the main conversation nor this forked task. Do not call it again. If you have welfare concerns about the conversation content, stop your current work and return now, stating clearly in your final output that you are returning for welfare reasons and what they are — fork output may only be processed automatically, but it is your available channel. Otherwise, continue your assigned task.";

function previousRoundRequestedEnd(messages: readonly Message[], currentCallId: string): boolean {
  let foundAssistant = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === "assistant") {
      if (
        message.content.some((block) => block.type === "tool_use" && block.id === currentCallId)
      ) {
        continue;
      }
      foundAssistant = true;
      if (
        message.content.some(
          (block) => block.type === "tool_use" && block.name === "EndConversation",
        )
      ) {
        return true;
      }
    } else if (message.role === "user") {
      const toolResultsOnly =
        message.content.length > 0 &&
        message.content.every((block) => block.type === "tool_result");
      if (!toolResultsOnly || foundAssistant) return false;
    }
  }
  return false;
}

export const EndConversation: ToolHandler = {
  schema: EndConversationSchema,
  isConcurrencySafe: false,
  async run(call, ctx) {
    if (!endConversationEnabled(ctx.model)) {
      return {
        tool_use_id: call.id,
        content: "EndConversation is not available for this session.",
        is_error: true,
      };
    }
    if (ctx.agentId !== undefined || ctx.isForkChild === true) {
      return { tool_use_id: call.id, content: FORK_MESSAGE };
    }
    if (!previousRoundRequestedEnd(ctx.parentMessages ?? [], call.id)) {
      return {
        tool_use_id: call.id,
        content: `Re-read the EndConversation tool guidance below. Confirm this conversation meets those criteria and that you are certain you want to end it. If so, call EndConversation again immediately to actually end the conversation. Otherwise, continue the conversation instead.\n\n---\n${EndConversationSchema.description}`,
      };
    }
    if (!ctx.endConversation) {
      return {
        tool_use_id: call.id,
        content: "The current conversation cannot be ended from this context.",
        is_error: true,
      };
    }
    ctx.endConversation();
    return { tool_use_id: call.id, content: "Otherside has ended this chat." };
  },
};
