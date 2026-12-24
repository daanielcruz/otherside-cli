import { activeWindowTask } from "@/engine/computer-use/mission.ts";
import { queuePreTurnMetaEntries, withdrawMetaMessages } from "@/engine/queue/meta-messages.ts";
import type { WorkRequest } from "@/engine/voice/conversation/contract.ts";
import { voiceNextLineReminder } from "@/harness/routines/voice-conversation/index.ts";
import { type PendingPermission, peek as peekPermission } from "@/kernel/channels/permission.ts";
import { toolLabelFor } from "@/kernel/channels/tool-label.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** The owner of the reminder a spoken request's turn reads, among the session's meta messages. */
const SPOKEN_TURN_OWNER = "voice-spoken-turn";

const APPROVAL_PREFIX = "Only the app, and no spoken word, can settle what the work waits for: ";

export const WAITING_FOR_PERMISSION =
  "A permission request is waiting on the user's screen; the user answers it there.";
export const WORK_CANCELLED = "The work was cancelled.";

/** Queues the voice reminder the spoken request's turn reads right before its words. */
export function queueSpokenTurnReminder(sessionId: string): void {
  const active = activeWindowTask(sessionId);
  const text = active
    ? `${voiceNextLineReminder()}\nA Computer Use task (${active.taskId}) is currently running on this Mac. If the user is redirecting, correcting, or stopping it, call ComputerUse with action "steer" or "stop" on "${active.taskId}" instead of starting a new run.`
    : voiceNextLineReminder();
  queuePreTurnMetaEntries(sessionId, SPOKEN_TURN_OWNER, [{ kind: "text", text }]);
}

/** Takes back a reminder no turn has carried yet: the request's words did not go out. */
export function withdrawSpokenTurnReminder(sessionId: string): void {
  withdrawMetaMessages(sessionId, SPOKEN_TURN_OWNER);
}

function commandDescription(pending: PendingPermission): string {
  if (isRecord(pending.input)) {
    if (
      typeof pending.input.description === "string" &&
      pending.input.description.trim().length > 0
    ) {
      return pending.input.description.trim();
    }
    if (typeof pending.input.command === "string" && pending.input.command.trim().length > 0) {
      return pending.input.command.trim();
    }
  }
  return pending.argsPreview.trim();
}

/** Progress sentence for a permission waiting on screen. */
function approvalNotice(pending: PendingPermission): string {
  if (pending.toolName === "Bash") {
    const description = commandDescription(pending);
    return description.length > 0
      ? `${APPROVAL_PREFIX}an approval to run a command (${description}).`
      : `${APPROVAL_PREFIX}an approval to run a command.`;
  }
  if (pending.toolName === "WebFetch") {
    return `${APPROVAL_PREFIX}an approval to fetch a web page.`;
  }
  if (pending.toolName === "ComputerUse") {
    return `${APPROVAL_PREFIX}a Computer Use confirmation on screen.`;
  }
  const label =
    toolLabelFor({ name: pending.toolName, args: pending.input }).trim() || pending.toolName;
  return `${APPROVAL_PREFIX}an approval to use a tool (${label}).`;
}

/** Progress sentence told to the voice when a permission or question opens on screen. */
export function waitingForDecisionNotice(): string {
  const pending = peekPermission();
  if (pending === null) return WAITING_FOR_PERMISSION;
  return approvalNotice(pending);
}

/** The user's recorded words that came with a request, for a session model that can listen. */
export function speechBlocks(request: WorkRequest): ContentBlock[] {
  return (request.speech ?? []).map(
    (clip): ContentBlock => ({
      type: "audio",
      source: {
        type: "base64",
        media_type: clip.mediaType,
        data: Buffer.from(clip.data).toString("base64"),
      },
      durationSeconds: clip.durationSeconds,
    }),
  );
}

/** The request as the model reads it when the user's recorded words come with it. */
export function spokenBlocks(request: WorkRequest): { blocks?: ContentBlock[] } {
  const speech = speechBlocks(request);
  if (speech.length === 0) return {};
  return { blocks: [{ type: "text", text: request.text }, ...speech] };
}
