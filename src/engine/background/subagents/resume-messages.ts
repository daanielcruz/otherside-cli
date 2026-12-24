import { appendAgentRecordRaw } from "@/engine/session/append.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import { sanitizeMessages } from "@/engine/translator/sanitize.ts";
import type { AgentMessageAddressing } from "@/kernel/std/types/agent-message.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ForkResumeProfile } from "./durable-profile.ts";
import { pendingAgentSteers, takeAgentSteers } from "./fork/steering.ts";

export function snapshotMessages(messages: Message[] | undefined): Message[] | undefined {
  return messages?.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((block) => ({ ...block }))
      : message.content,
  }));
}

export function mergeResumedMessages(args: {
  baseMessages?: Message[];
  history: Message[];
  steers: Message[];
  prompt: string;
  compacted?: boolean;
  /**
   * Each request of a fork that carries its parent's turn is fitted to its route when it
   * is sent, so its messages keep every reference; another agent's go out as they are here.
   */
  inheritsParentTurn?: boolean;
}): Message[] {
  const fitting =
    args.inheritsParentTurn === true
      ? { preserveToolReferences: true, preservePromptSubmitContext: true }
      : undefined;
  const promptMessage: Message = {
    role: "user",
    content: [{ type: "text", text: args.prompt }],
  };
  if (args.baseMessages === undefined || args.compacted === true) {
    return sanitizeMessages([...args.history, ...args.steers, promptMessage], fitting);
  }

  const durableIds = new Set(
    args.history.flatMap((message) => (message.id === undefined ? [] : [message.id])),
  );
  const baseMessages = (snapshotMessages(args.baseMessages) ?? []).filter(
    (message) => message.id === undefined || !durableIds.has(message.id),
  );
  return sanitizeMessages(
    [...baseMessages, ...transcriptAfterInitialPrompt(args.history), ...args.steers, promptMessage],
    fitting,
  );
}

/**
 * The transcript past the prompt the base messages already end with. A notice
 * told along with that prompt stays: it is what the agent was told it could
 * load and where it may write, and dropping it would announce everything again.
 */
function transcriptAfterInitialPrompt(history: Message[]): Message[] {
  const [first, ...rest] = history;
  if (first?.role !== "user") return history;
  const notices = first.content.filter(
    (block) =>
      block.type === "text" &&
      (block.availabilityNotice !== undefined || block.openingNotice !== undefined),
  );
  return notices.length > 0 ? [{ role: "user", content: notices }, ...rest] : rest;
}

export interface UndrainedSteer {
  message: Message;
  text: string;
  queueId?: string;
  agentMessage?: AgentMessageAddressing;
}

/** Ids of the steers already waiting, which is what a resume accepted at this moment. */
export function queuedSteerIds(forkId: string): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const queued of pendingAgentSteers(forkId)) {
    if (queued.queueId !== undefined) ids.add(queued.queueId);
  }
  return ids;
}

export function drainUndrainedSteers(forkId: string, ids: ReadonlySet<string>): UndrainedSteer[] {
  const steers: UndrainedSteer[] = [];
  for (const queued of takeAgentSteers(forkId, ids)) {
    steers.push({
      message: {
        role: "user",
        content: queued.blocks,
        ...(queued.queueId !== undefined ? { id: queued.queueId } : {}),
      },
      text: queued.text,
      ...(queued.queueId !== undefined ? { queueId: queued.queueId } : {}),
      ...(queued.agentMessage !== undefined ? { agentMessage: queued.agentMessage } : {}),
    });
  }
  return steers;
}

// Persist each undrained steer as a user record in the sidechain transcript, in
// queue order, immediately before the resume prompt record (which the fork loop
// writes when the resumed run starts). Without this, only the prompt is
// persisted, so a second resume rebuilds history missing these steers and the
// agent's replies reference a message that is no longer there.
export async function persistResumeSteerRecords(
  profile: ForkResumeProfile,
  steers: UndrainedSteer[],
): Promise<void> {
  for (const steer of steers) {
    await appendAgentRecordRaw(
      {
        cwd: profile.ctx.originalCwd ?? profile.ctx.cwd,
        sessionId: profile.ctx.sessionId,
        agentId: profile.forkId,
      },
      {
        type: "user_message",
        ts: nowIso(),
        content: steer.text,
        provider: profile.ctx.provider,
        model: profile.ctx.model,
        isSidechain: true,
        ...(steer.queueId !== undefined ? { queueId: steer.queueId } : {}),
        ...(steer.agentMessage !== undefined ? { agentMessage: steer.agentMessage } : {}),
        ...(profile.spec.parentToolCallId !== undefined
          ? { parentToolCallId: profile.spec.parentToolCallId }
          : {}),
        ...(profile.spec.agentId !== undefined ? { agentId: profile.spec.agentId } : {}),
      },
    );
  }
}
