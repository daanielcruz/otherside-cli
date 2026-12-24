import { isRecord } from "@/kernel/std/value-guards.ts";

/**
 * One end of a message between conversations: the main conversation, or an agent.
 * An agent is known by its id; `agentType` (the definition it runs) and
 * `description` (its task's own) are present when its task was resolved.
 */
export type AgentMessageParty =
  | { readonly kind: "main" }
  | {
      readonly kind: "agent";
      readonly id: string;
      readonly agentType?: string;
      readonly description?: string;
    };

/**
 * Who wrote a message and whom it reached. It is the screen's account of the
 * message; the recipient's model reads its own text, which names the sender by id.
 */
export interface AgentMessageAddressing {
  readonly from: AgentMessageParty;
  readonly to: AgentMessageParty;
  /** The id of the message this one answers. */
  readonly replyTo?: string;
}

/** A message between conversations: who wrote it, whom it reached, and what it says. */
export interface AgentMessage {
  readonly addressing: AgentMessageAddressing;
  readonly body: string;
}

export const MAIN_PARTY: AgentMessageParty = { kind: "main" };

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readParty(value: unknown): AgentMessageParty | null {
  if (!isRecord(value)) return null;
  if (value.kind === "main") return MAIN_PARTY;
  if (value.kind !== "agent" || typeof value.id !== "string") return null;
  const agentType = optionalString(value.agentType);
  const description = optionalString(value.description);
  return {
    kind: "agent",
    id: value.id,
    ...(agentType !== undefined ? { agentType } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/** Reads addressing stored with a record, or null when the value is not one. */
export function readAgentMessageAddressing(value: unknown): AgentMessageAddressing | null {
  if (!isRecord(value)) return null;
  const from = readParty(value.from);
  const to = readParty(value.to);
  if (from === null || to === null) return null;
  const replyTo = optionalString(value.replyTo);
  return { from, to, ...(replyTo !== undefined ? { replyTo } : {}) };
}
