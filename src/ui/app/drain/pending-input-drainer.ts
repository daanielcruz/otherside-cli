import { isLocalCommandInput } from "@/commands/dispatch.ts";
import { queuedInputParts } from "@/engine/queue/runtime/turn-prompts.ts";
import { drainedUserRecord } from "@/engine/queue/turn/tui-observer.ts";
import { appendRecords, type Session } from "@/engine/session/index.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { BrokerState } from "@/kernel/std/types/request.ts";
import { getQueueMessages, type QueuedMessage, queueActions } from "@/store/index.ts";
import type { ScreeningFingerprint } from "@/store/queue-store/index.ts";
import {
  type PromptHookGate,
  screeningsFresh,
  screenQueuedPrompts,
} from "@/ui/app/dispatch/prompt-hook-gate.ts";
import { isScreeningHeld } from "@/ui/app/dispatch/prompt-screening.ts";
import { queuedEntryWithdrawal } from "@/ui/app/drain/queue.ts";

/** What a running turn hands its drainer to deliver queued input durably. */
export interface ActiveTurnDelivery {
  session: Session;
  /** The route the turn runs on, named by each delivery record. */
  turnState: Readonly<BrokerState>;
  /** Settles the reply streamed so far, so its record precedes the deliveries. */
  settleLiveReply: () => Promise<void>;
  /** Whether the turn that asked for the input still owns the conversation. */
  isCurrent: () => boolean;
}

export interface PendingInputDrainerDeps {
  /** Screens a prompt nothing screened when it queued, as a prompt sent on its own is screened. */
  promptHookGate: PromptHookGate;
  readScreening: () => ScreeningFingerprint;
}

/**
 * Takes the queued plain prompts into the running turn after a round of tool
 * results, in queue order: during a turn only plain messages steer, so commands
 * and shell lines are stepped over and wait for the turn to end. A prompt screened when it queued carries that
 * answer's context; one nothing screened passes its UserPromptSubmit hooks now,
 * and one they block is dropped from the queue and withdrawn. Selection leaves the
 * queue intact. The delivery records are appended as one payload, and only their
 * acceptance — the turn still current and every selected entry still queued —
 * removes the selected ids. Input the turn does not accept stays queued, so a
 * cancel or a failed write leaves nothing half-delivered.
 */
export function createPendingInputDrainer(deps: PendingInputDrainerDeps) {
  const { promptHookGate, readScreening } = deps;
  return async (delivery: ActiveTurnDelivery): Promise<DrainedQueuedMessage[]> => {
    if (!delivery.isCurrent()) return [];
    const selected = selectSteeringPrompts(readScreening());
    if (selected.length === 0) return [];
    await delivery.settleLiveReply();
    const screened = await screenQueuedPrompts(
      selected,
      promptHookGate,
      delivery.isCurrent,
      readScreening,
    );
    if (screened === null || !delivery.isCurrent() || !screeningsFresh(screened, readScreening()))
      return [];
    const delivered = screened.flatMap((prompt) =>
      prompt.blocked ? [] : [drainedMessage(prompt.entry, prompt.additionalContext)],
    );
    const modelParts = queuedInputParts(delivered);
    const deliveryRecords = delivered.map((message, index) => ({
      ...drainedUserRecord(message, delivery.turnState),
      modelContent: modelParts[index] ?? [],
    }));
    const withdrawalRecords = screened.flatMap((prompt) =>
      prompt.blocked ? [queuedEntryWithdrawal(prompt.entry)] : [],
    );
    let accepted = false;
    await appendRecords(delivery.session, [...deliveryRecords, ...withdrawalRecords], {
      accept: () => {
        accepted =
          delivery.isCurrent() &&
          screeningsFresh(screened, readScreening()) &&
          queueActions.removeSelection(selected.map((entry) => entry.id));
        return accepted;
      },
    });
    if (!accepted) return [];
    for (const prompt of screened) {
      if (prompt.blocked) prompt.entry.spoken?.onWithdrawn();
      else prompt.entry.spoken?.onDelivered?.();
    }
    return delivered.map((message, index) => {
      const recordUuid = deliveryRecords[index]?.uuid;
      return recordUuid ? { ...message, recordUuid } : message;
    });
  };
}

// A prompt whose hooks still run, or whose answer went stale, holds itself and
// every prompt behind it, so prompts keep their order.
function selectSteeringPrompts(fresh: ScreeningFingerprint): readonly QueuedMessage[] {
  const selected: QueuedMessage[] = [];
  for (const entry of getQueueMessages()) {
    if (entry.spoken === undefined && isLocalCommandInput(entry.expanded)) continue;
    if (isScreeningHeld(entry, fresh)) break;
    selected.push(entry);
  }
  return selected;
}

function drainedMessage(entry: QueuedMessage, additionalContext: string[]): DrainedQueuedMessage {
  const blocks = entry.blocks ?? [{ type: "text" as const, text: entry.expanded }];
  return {
    text: entry.expanded,
    queueId: entry.id,
    blocks,
    hookContext: additionalContext,
    ...(entry.pastedImages && entry.pastedImages.length > 0
      ? { pastedImages: entry.pastedImages }
      : {}),
    ...(entry.remotePayload ? { remotePayload: entry.remotePayload } : {}),
    ...(entry.spoken ? { fromVoice: true, callerMayNotKnow: entry.spoken.callerMayNotKnow } : {}),
  };
}
