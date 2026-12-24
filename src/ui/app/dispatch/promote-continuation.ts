import { slashCommandName } from "@/commands/dispatch.ts";
import type { TurnGuard, TurnReservation } from "@/engine/queue/runtime/turn/guard.ts";
import { appendRecords, type Session } from "@/engine/session/index.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import {
  isSelectionQueued,
  type QueuedMessage,
  queueActions,
  type ScreeningFingerprint,
} from "@/store/queue-store/index.ts";
import type { HandleSlash, QueuedDelivery, RunSubmittedTurn } from "@/store/turn-run/index.ts";
import {
  type ShowDismissibleError,
  unsentQueuedInputError,
} from "@/ui/app/dispatch/dismissible-error.ts";
import {
  createPromptHookGate,
  type PromptHookGate,
  type ScreenedPrompt,
  screeningsFresh,
  screenQueuedPrompts,
} from "@/ui/app/dispatch/prompt-hook-gate.ts";
import type { TurnContinuation } from "@/ui/app/drain/post-turn.ts";
import { queuedEntryWithdrawal } from "@/ui/app/drain/queue.ts";
import type { TranscriptSetters } from "@/ui/transcript/stream/setters.ts";

export interface PromoteContinuationDeps {
  /** Where a selection its hooks blocked entirely is withdrawn. */
  session: Session;
  currentConfig: () => UserConfig;
  readScreening: () => ScreeningFingerprint;
  setTranscript: TranscriptSetters["setTranscript"];
  turnGuard: TurnGuard;
  handleSlash: HandleSlash;
  runSubmittedTurn: RunSubmittedTurn;
  requestBackgroundResume: () => void;
  /** Reports queued input a promotion could not send; dismissing it touches no turn. */
  showDismissibleError: ShowDismissibleError;
  acknowledgeCommand?: (id: string, text: string) => void;
  promptHookGate?: PromptHookGate;
}

/** How a promotion ended for the snapshot it was handed. */
interface PromotionOutcome {
  accepted: boolean;
  /**
   * No turn took the selection, so what is still queued is promoted afresh: a
   * selected entry left the queue before acceptance, or the hooks blocked them all.
   */
  promoteRemaining: boolean;
}

export function createPromoteContinuation(deps: PromoteContinuationDeps) {
  const { session, currentConfig, setTranscript, turnGuard, handleSlash, runSubmittedTurn } = deps;
  const promptHookGate =
    deps.promptHookGate ?? createPromptHookGate({ currentConfig, setTranscript });

  // Selection and execution share one synchronous run, so a command cannot
  // leave the queue between them; its receipt only acknowledges what already ran.
  const promoteCommand = (continuation: TurnContinuation, reservation: TurnReservation): void => {
    const entry = continuation.entries?.[0];
    if (entry) {
      queueActions.removeById(entry.id);
      deps.acknowledgeCommand?.(entry.id, entry.expanded);
    }
    turnGuard.cancelReservation(reservation);
    deps.requestBackgroundResume();
  };

  // Each prompt passes its own hooks, as one the running turn takes in does: the
  // passing ones go in one turn with their context, the blocked ones are withdrawn
  // in the same write. The whole snapshot is accepted or none of it: acceptance
  // requires every selected entry to still be queued when its records are durable,
  // and only then removes them.
  const promotePrompts = async (
    entries: readonly QueuedMessage[],
    reservation: TurnReservation,
  ): Promise<PromotionOutcome> => {
    const outcome: PromotionOutcome = { accepted: false, promoteRemaining: false };
    const ids = entries.map((entry) => entry.id);
    let screened: ScreenedPrompt[] | null = null;
    const canAccept = (): boolean => {
      outcome.promoteRemaining =
        !isSelectionQueued(ids) ||
        screened === null ||
        !screeningsFresh(screened, deps.readScreening());
      return !outcome.promoteRemaining;
    };
    const onAccepted = (): void => {
      outcome.accepted = true;
      queueActions.removeByIds(ids);
    };
    try {
      screened = await screenQueuedPrompts(
        entries,
        promptHookGate,
        () => turnGuard.owns(reservation),
        deps.readScreening,
      );
      if (!turnGuard.owns(reservation)) return outcome;
      if (!canAccept() || screened === null) return outcome;
      const delivered = screened.flatMap(deliveredEntry);
      const withdrawn = screened.flatMap((prompt) => (prompt.blocked ? [prompt.entry] : []));
      if (delivered.length === 0) {
        await appendRecords(session, withdrawn.map(queuedEntryWithdrawal), {
          accept: () => {
            if (!turnGuard.owns(reservation) || !canAccept()) return false;
            onAccepted();
            return true;
          },
        });
        if (outcome.accepted) {
          for (const entry of withdrawn) entry.spoken?.onWithdrawn();
        }
        outcome.promoteRemaining ||= outcome.accepted;
        return outcome;
      }
      const singleSpoken = delivered.length === 1 ? delivered[0] : undefined;
      if (singleSpoken?.spoken !== undefined) {
        const spoken = singleSpoken.spoken;
        let acceptedSpoken = false;
        spoken.prepareAtRest();
        try {
          await runSubmittedTurn(singleSpoken.expanded, {
            reservation,
            fromVoice: true,
            queueId: singleSpoken.id,
            ...(spoken.blocks ? { blocks: spoken.blocks } : {}),
            ...(singleSpoken.hookContext?.length
              ? { additionalContext: [...singleSpoken.hookContext] }
              : {}),
            ...(withdrawn.length > 0 ? { withdrawnEntries: withdrawn } : {}),
            canAccept,
            onAccepted: () => {
              acceptedSpoken = true;
              onAccepted();
            },
          });
        } finally {
          if (acceptedSpoken) spoken.onPromotedTurnEnd?.();
          else spoken.abortAtRest();
        }
        return outcome;
      }
      await runSubmittedTurn(delivered.map((entry) => entry.expanded).join("\n"), {
        reservation,
        queuedEntries: delivered,
        ...(withdrawn.length > 0 ? { withdrawnEntries: withdrawn } : {}),
        canAccept,
        onAccepted,
      });
    } catch (error) {
      // Only input the turn never accepted is still queued and unsent.
      if (outcome.accepted) throw error;
      deps.showDismissibleError(unsentQueuedInputError(error));
    }
    return outcome;
  };

  return async (continuation: TurnContinuation): Promise<boolean> => {
    const { nextText, entries = [] } = continuation;
    if (nextText === null) return false;
    const reservation = turnGuard.reserve();
    if (!reservation) return false;
    let outcome: PromotionOutcome | undefined;
    try {
      const origin = entries[0]?.origin;
      if (
        entries[0]?.spoken === undefined &&
        slashCommandName(nextText) !== null &&
        handleSlash(nextText, reservation, origin)
      ) {
        promoteCommand(continuation, reservation);
        return true;
      }
      outcome = await promotePrompts(entries, reservation);
      return outcome.accepted;
    } finally {
      turnGuard.cancelReservation(reservation);
      // Released first: a wake finds the guard idle and selects what is still queued.
      if (outcome?.promoteRemaining) deps.requestBackgroundResume();
    }
  };
}

/** What a screened prompt delivers: a passing one with its hooks' context, a blocked one nothing. */
function deliveredEntry(prompt: ScreenedPrompt): QueuedDelivery[] {
  if (prompt.blocked) return [];
  if (prompt.additionalContext.length === 0) return [prompt.entry];
  return [{ ...prompt.entry, hookContext: prompt.additionalContext }];
}
