import {
  MAIN_ADDRESS,
  readAddressedMessageText,
  readInboxMessageNotification,
} from "@/engine/agents/inbox.ts";
import type { AttachmentRecord, UserMessageRecord } from "@/engine/session/record/schema.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { taskNotificationFromAttachment } from "@/engine/session/transcript/record-format.ts";
import {
  type AgentMessage,
  type AgentMessageAddressing,
  type AgentMessageParty,
  MAIN_PARTY,
} from "@/kernel/std/types/agent-message.ts";

/** The row a message from another conversation shows as, live and after a resume. */
export function agentMessageEntry(id: string, message: AgentMessage): TranscriptEntry {
  return { id, kind: "agent_message", text: message.body, agentMessage: message.addressing };
}

/** The party an address names when nothing more is known about it. */
export function addressedParty(address: string | undefined): AgentMessageParty {
  return address === MAIN_ADDRESS ? MAIN_PARTY : { kind: "agent", id: address ?? "" };
}

/**
 * The message an attachment delivered to the main conversation, or null when it
 * delivered none. The record's own addressing names the parties; one written
 * without it still says who sent it, by id.
 */
export function agentMessageFromAttachment(record: AttachmentRecord): AgentMessage | null {
  const notification = taskNotificationFromAttachment(record.attachment);
  const text = notification === null ? null : readInboxMessageNotification(notification);
  if (text === null) return null;
  const read = readAddressedMessageText(text);
  return {
    addressing: record.agentMessage ?? addressingByAddress(read.from, read.replyTo),
    body: read.message,
  };
}

/** The message a user record carries when another conversation sent it, or null. */
export function agentMessageFromUserRecord(record: UserMessageRecord): AgentMessage | null {
  if (record.agentMessage === undefined) return null;
  return {
    addressing: record.agentMessage,
    body: readAddressedMessageText(record.content).message,
  };
}

function addressingByAddress(
  from: string | undefined,
  replyTo: string | undefined,
): AgentMessageAddressing {
  return {
    from: addressedParty(from),
    to: MAIN_PARTY,
    ...(replyTo !== undefined ? { replyTo } : {}),
  };
}
