import { isLocalCommandInput } from "@/commands/dispatch.ts";
import type { WaitingPrompts } from "@/engine/queue/runtime/turn/send-now.ts";
import { getQueueMessages } from "@/store/queue-store/index.ts";

/** The terminal queue's plain prompts, what the send-now key delivers; commands wait for their turn. */
export function waitingQueuedPrompts(): WaitingPrompts {
  const prompts = getQueueMessages().filter(
    (entry) => entry.spoken !== undefined || !isLocalCommandInput(entry.expanded),
  );
  return {
    count: prompts.length,
    unsettled: prompts.some((entry) => entry.screening?.state === "pending"),
  };
}
