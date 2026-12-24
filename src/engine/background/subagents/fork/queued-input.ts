import { queuedInputParts } from "@/engine/queue/runtime/turn-prompts.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { ForkSpec, SidechainRecord } from "./types.ts";

export function injectQueuedUserInput(args: {
  spec: ForkSpec;
  fork: Message[];
  ctx: RequestContext;
  appendSidechainRecord: (record: SidechainRecord) => void;
}): boolean {
  if (!args.spec.pendingUserInputDrainer) return false;
  const queuedMessages = args.spec.pendingUserInputDrainer();
  if (queuedMessages.length === 0) return false;
  const parts = queuedInputParts(queuedMessages);
  args.fork.push({ role: "user", content: parts.flat() });
  for (const [index, msg] of queuedMessages.entries()) {
    const inlineImages = msg.blocks.filter((block) => block.type === "image");
    args.appendSidechainRecord({
      type: "user_message",
      ts: nowIso(),
      content: msg.text,
      modelContent: parts[index] ?? [],
      provider: args.ctx.provider,
      model: args.ctx.model,
      ...(msg.queueId !== undefined ? { queueId: msg.queueId } : {}),
      ...(inlineImages.length > 0 ? { inlineImages } : {}),
      ...(msg.agentMessage !== undefined ? { agentMessage: msg.agentMessage } : {}),
    });
  }
  return true;
}
