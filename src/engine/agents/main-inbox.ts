import { agentMessageAddressing } from "@/engine/agents/agent-message-parties.ts";
import { registerMainAgent, resolveAgentId } from "@/engine/agents/inbox.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { InboxDelivery } from "@/engine/queue/priority.ts";
import { bindNotificationStore } from "@/engine/session/notification-store.ts";
import type { Session } from "@/engine/session/record/state.ts";

export function registerMainInbox(sessionId: string, session?: Session): () => void {
  const unbind = session === undefined ? undefined : bindNotificationStore(session);
  const unregister = registerMainAgent(sessionId, (message) => {
    // The sender is resolved as the message is accepted, while its task is still live.
    emitQueue.emit({
      class: "deferred_output",
      sessionId,
      target: "both",
      payload: { kind: "agent_message", message, addressing: agentMessageAddressing(message) },
      replayKey: `inbox:${message.id}`,
    });
  });
  return () => {
    unbind?.();
    unregister();
    emitQueue.cancel(
      (item) => item.payload.kind === "agent_message" && item.payload.message.to === sessionId,
      "inbox-closed",
    );
  };
}

export function pendingMainInboxMessages(): readonly InboxDelivery[] {
  const sessionId = resolveAgentId("main");
  if (sessionId === null) return [];
  return emitQueue
    .peek()
    .flatMap((item) =>
      item.payload.kind === "agent_message" && item.payload.message.to === sessionId
        ? [{ message: item.payload.message, addressing: item.payload.addressing }]
        : [],
    );
}
