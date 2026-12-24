import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { getQueueMessages } from "@/store/queue-store/index.ts";
import {
  type HandleSlash,
  type OutgoingPrompt,
  type RunSubmittedTurn,
  type SubmitPrompt,
  submittedPromptCountRef,
} from "@/store/turn-run/index.ts";
import {
  type ShowDismissibleError,
  showEscapedFailure,
} from "@/ui/app/dispatch/dismissible-error.ts";
import type { PromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";

export interface SubmitPromptDeps {
  turnGuard: TurnGuard;
  promptHookGate: PromptHookGate;
  runSubmittedTurn: RunSubmittedTurn;
  handleSlash: HandleSlash;
  requestBackgroundResume: () => void;
  showDismissibleError: ShowDismissibleError;
}

/**
 * Sends a prompt, typed or from a paired device. A prompt typed with the session
 * idle runs at once as its own turn with its own hooks, even while input waits in
 * the queue behind a screening: that input keeps its place and goes after it.
 * A paired device's prompt joins the end of a waiting queue
 * instead and the queue is promoted. A paired device's slash command runs as one typed here does, ahead
 * of the prompt hooks, which screen prompts and not commands; one that would
 * open a panel here is refused with a row the device shows. Nobody awaits a
 * submission, so a failure that escapes it is shown rather than ending the process.
 */
export function createSubmitPrompt(deps: SubmitPromptDeps): SubmitPrompt {
  const { turnGuard, promptHookGate, runSubmittedTurn, handleSlash } = deps;

  const runPrompt = async ({ text, enqueue, turnOptions }: OutgoingPrompt): Promise<void> => {
    if (turnOptions?.isRemote === true && getQueueMessages().length > 0) {
      enqueue();
      deps.requestBackgroundResume();
      return;
    }
    const reservation = turnGuard.reserve();
    if (!reservation) {
      enqueue();
      return;
    }
    try {
      if (turnOptions?.isRemote === true && handleSlash(text, reservation, "paired-device")) return;
      await promptHookGate(text, async (additionalContext) => {
        if (!turnGuard.owns(reservation)) return;
        await runSubmittedTurn(text, { ...turnOptions, additionalContext, reservation });
      });
    } finally {
      turnGuard.cancelReservation(reservation);
    }
  };

  return async (prompt) => {
    submittedPromptCountRef.current += 1;
    const submitted = runPrompt(prompt);
    showEscapedFailure(submitted, deps.showDismissibleError);
    await submitted.catch(() => {});
  };
}
