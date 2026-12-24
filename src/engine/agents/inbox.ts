import { escapeXml } from "@/engine/background/tasks/notification.ts";
import { decodeTaskNoticeXml } from "@/engine/session/transcript/record-format.ts";

export interface InboxMessage {
  id: string;
  to: string;
  from?: string;
  message: string;
  replyTo?: string;
  enqueuedAt: number;
  delivered: boolean;
}

/** A message with the sender and the message it answers, as its addressed text names them. */
export interface AddressedMessage {
  message: string;
  from?: string | undefined;
  replyTo?: string | undefined;
}

const FROM_MARK = "From ";
const REPLY_MARK = "Reply to ";
const MARK_SEPARATOR = " · ";
const MARKS_OPEN = "[";
const MARKS_CLOSE = "]\n";

/**
 * How a delivered message reads to the agent receiving it. An agent that cannot tell
 * who wrote to it cannot answer them, so the sender leads whenever one is known.
 */
export function addressedMessageText(message: AddressedMessage): string {
  const marks: string[] = [];
  if (message.from !== undefined) marks.push(`${FROM_MARK}${message.from}`);
  if (message.replyTo !== undefined) marks.push(`${REPLY_MARK}${message.replyTo}`);
  return marks.length === 0
    ? message.message
    : `${MARKS_OPEN}${marks.join(MARK_SEPARATOR)}${MARKS_CLOSE}${message.message}`;
}

/**
 * The inverse of `addressedMessageText`, for text known to have been addressed by it.
 * Text that opens with no marks reads as a message from no one in particular.
 */
export function readAddressedMessageText(text: string): AddressedMessage {
  const close = text.indexOf(MARKS_CLOSE);
  if (!text.startsWith(MARKS_OPEN) || close === -1) return { message: text };
  const read: AddressedMessage = { message: text.slice(close + MARKS_CLOSE.length) };
  for (const mark of text.slice(MARKS_OPEN.length, close).split(MARK_SEPARATOR)) {
    if (mark.startsWith(FROM_MARK)) read.from = mark.slice(FROM_MARK.length);
    else if (mark.startsWith(REPLY_MARK)) read.replyTo = mark.slice(REPLY_MARK.length);
    else return { message: text };
  }
  return read;
}

export function inboxMessageNotification(message: InboxMessage): string {
  return [
    "<agent-message>",
    `<message-id>${escapeXml(message.id)}</message-id>`,
    `<summary>${escapeXml(addressedMessageText(message))}</summary>`,
    "</agent-message>",
  ].join("\n");
}

const INBOX_NOTIFICATION =
  /^<agent-message>\n<message-id>[^<]*<\/message-id>\n<summary>([\s\S]*)<\/summary>\n<\/agent-message>$/;

/**
 * The inverse of `inboxMessageNotification`: the addressed text the notification
 * delivered, or null when it delivered no message.
 */
export function readInboxMessageNotification(notification: string): string | null {
  const summary = INBOX_NOTIFICATION.exec(notification)?.[1];
  return summary === undefined ? null : (decodeTaskNoticeXml(summary) ?? "");
}

export type InboxFailureCode = "unknown_recipient" | "inbox_unavailable";

export type InboxDeliveryResult =
  | { delivered: true; messageId: string; agentId: string }
  | { delivered: false; code: InboxFailureCode; reason: string };

type DeliveryHandler = (message: InboxMessage) => void;

// Addressing is id-only. "main" is the one reserved address — the standing
// channel to the main conversation, not an agent name.
export const MAIN_ADDRESS = "main";
const queues = new Map<string, InboxMessage[]>();
const deliveryHandlers = new Map<string, DeliveryHandler>();
let mainAgentId: string | null = null;
let counter = 0;

function nextId(): string {
  counter++;
  return `msg_${Date.now()}_${counter.toString(36)}`;
}

export function registerMainAgent(agentId: string, onMessage?: DeliveryHandler): () => void {
  mainAgentId = agentId;
  return registerAgent(agentId, onMessage);
}

export function registerAgent(agentId: string, onMessage?: DeliveryHandler): () => void {
  if (!queues.has(agentId)) queues.set(agentId, []);
  if (onMessage) deliveryHandlers.set(agentId, onMessage);
  return () => unregisterAgent(agentId);
}

export function unregisterAgent(agentId: string): void {
  queues.delete(agentId);
  deliveryHandlers.delete(agentId);
  if (mainAgentId === agentId) mainAgentId = null;
}

export function resolveAgentId(id: string): string | null {
  if (id === MAIN_ADDRESS && mainAgentId !== null) return mainAgentId;
  return queues.has(id) ? id : null;
}

export function enqueue(
  to: string,
  message: string,
  replyTo?: string,
  from?: string,
): InboxDeliveryResult {
  const agentId = resolveAgentId(to);
  if (agentId === null) {
    return {
      delivered: false,
      code: "unknown_recipient",
      reason: `agent "${to}" is not registered`,
    };
  }
  const queue = queues.get(agentId);
  if (!queue) {
    return {
      delivered: false,
      code: "inbox_unavailable",
      reason: `agent "${agentId}" has no inbox`,
    };
  }
  const msg: InboxMessage = {
    id: nextId(),
    to: agentId,
    ...(from !== undefined ? { from } : {}),
    message,
    ...(replyTo !== undefined ? { replyTo } : {}),
    enqueuedAt: Date.now(),
    delivered: false,
  };
  const handler = deliveryHandlers.get(agentId);
  if (handler) {
    try {
      handler(msg);
      msg.delivered = true;
      return { delivered: true, messageId: msg.id, agentId };
    } catch (error) {
      return {
        delivered: false,
        code: "inbox_unavailable",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  queue.push(msg);
  return { delivered: true, messageId: msg.id, agentId };
}

export function dequeue(agentId: string): InboxMessage | null {
  const queue = queues.get(agentId);
  if (!queue || queue.length === 0) return null;
  const msg = queue.shift();
  if (!msg) return null;
  msg.delivered = true;
  return msg;
}

export function peek(agentId: string): InboxMessage[] {
  return [...(queues.get(agentId) ?? [])];
}

export function listAgents(): { agentId: string; pending: number }[] {
  return [...queues.entries()].map(([agentId, queue]) => ({
    agentId,
    pending: queue.length,
  }));
}

export function clear(): void {
  queues.clear();
  deliveryHandlers.clear();
  mainAgentId = null;
  counter = 0;
}
