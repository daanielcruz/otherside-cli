import { appendRecord, type Session } from "@/engine/session/index.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { HookOutcome } from "@/kernel/hooks/exec.ts";
import {
  type PromptScreening,
  screeningFingerprint,
  screeningStale,
  screenUserPrompt,
} from "@/kernel/hooks/prompt-screening.ts";

export { screeningFingerprint, screeningStale };

import {
  type QueuedMessage,
  queueActions,
  type ScreeningFingerprint,
} from "@/store/queue-store/index.ts";
import { queuedEntryWithdrawal } from "@/ui/app/drain/queue.ts";
import { formatHookOutcome } from "@/ui/app/status-text.ts";

const BLOCKED_NOTICE_OPENER = "UserPromptSubmit operation blocked by hook:";
const NO_STDERR = "No stderr output";

/** A queued prompt whose Enter-time answer is no longer trusted, so it is screened again. */
export function hasStaleScreening(entry: QueuedMessage, fresh: ScreeningFingerprint): boolean {
  return entry.screening?.state === "passed" && screeningStale(entry.screening.under, fresh);
}

/** A queued prompt that cannot leave the queue yet: its hooks still run, or its answer went stale. */
export function isScreeningHeld(entry: QueuedMessage, fresh: ScreeningFingerprint): boolean {
  return entry.screening?.state === "pending" || hasStaleScreening(entry, fresh);
}

/** The entry as it leaves the queue to be screened again, its stale answer dropped. */
export function withoutScreening(entry: QueuedMessage): QueuedMessage {
  const { screening: _stale, ...unscreened } = entry;
  return unscreened;
}

export interface EnterScreeningDeps {
  session: Session;
  /** The config in force when the prompt is queued — a directory move replaces it. */
  currentConfig: () => UserConfig;
  readScreening: () => ScreeningFingerprint;
  /** Restores a dropped prompt and its attachments into the current input. */
  handBack: (entry: QueuedMessage) => void;
  showNotice: (text: string) => void;
  showWarning: (text: string) => void;
  /** A settled answer can release input queued behind it. */
  requestBackgroundResume: () => void;
}

/**
 * Screens a prompt typed while a turn runs, at Enter:
 * it waits in the queue while its UserPromptSubmit hooks run, and nothing behind it
 * moves past it. A passing answer stays with the prompt and is what it carries when
 * it leaves; a blocked prompt never reaches the model — it leaves the queue, goes
 * back into the input, and a notice says why. An answer for a prompt that already
 * left the queue (taken back with Up) changes nothing.
 */
export function createEnterScreening(
  deps: EnterScreeningDeps,
): (entry: QueuedMessage) => Promise<void> {
  const { session, currentConfig, readScreening } = deps;
  return async (entry) => {
    queueActions.settleScreening(entry.id, { state: "pending" });
    const under = readScreening();
    let result: PromptScreening;
    try {
      result = await screenUserPrompt(currentConfig(), entry.expanded);
    } catch (error) {
      // The hooks could not answer now, so the prompt is screened when it leaves.
      if (queueActions.settleScreening(entry.id, null)) deps.requestBackgroundResume();
      throw error;
    }
    if (!result.blocked) {
      const settled = queueActions.settleScreening(entry.id, {
        state: "passed",
        additionalContext: result.additionalContext,
        under,
      });
      if (settled) {
        for (const warning of result.warnings) deps.showWarning(warning);
        deps.requestBackgroundResume();
      }
      return;
    }
    if (!queueActions.removeSelection([entry.id])) return;
    void appendRecord(session, queuedEntryWithdrawal(entry)).catch(() => {});
    deps.handBack(entry);
    deps.showNotice(droppedPromptNotice(result.blocking));
    deps.requestBackgroundResume();
  };
}

/**
 * The hook's own message on the one row the notice has: what it wrote to stderr
 * when it exited to block, else what stopped it.
 */
export function droppedPromptNotice(outcome: HookOutcome): string {
  const message =
    outcome.kind === "non_zero_exit"
      ? outcome.stderr.trim() || NO_STDERR
      : formatHookOutcome(outcome);
  return `${BLOCKED_NOTICE_OPENER} ${message.replace(/\s+/g, " ")}`;
}

/** Where a dropped prompt lands: alone in an empty input, else on the line after the draft. */
export function handedBackInput(current: string, handedBack: string): string {
  return current.trim() === "" ? handedBack : `${current}\n${handedBack}`;
}
