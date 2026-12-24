import type { SlashCommand } from "@/commands/catalog.ts";
import type { SlashContext, SlashResult } from "@/commands/types.ts";
import { CONVERSATION_DECLINED, toggleVoiceConversation } from "@/ui/app/voice/controller.ts";

export async function handleVoice(
  cmd: SlashCommand,
  _args: string,
  ctx: SlashContext,
): Promise<SlashResult> {
  const feedback = await toggleVoiceConversation({ session: ctx.session, broker: ctx.broker });
  if (feedback === null) return { kind: "instant", command: cmd };
  return { kind: "instant", command: cmd, feedback, failed: feedback !== CONVERSATION_DECLINED };
}
