import type { UserConfig } from "@/kernel/config/config.ts";
import { screenUserPrompt } from "@/kernel/hooks/prompt-screening.ts";

export { withHookContext } from "@/harness/reminders/prompt-submit-context.ts";

import type { QueuedMessage, ScreeningFingerprint } from "@/store/queue-store/index.ts";
import { nextTranscriptId } from "@/store/turn-tracking/index.ts";
import { screeningStale } from "@/ui/app/dispatch/prompt-screening.ts";
import { formatHookOutcome } from "@/ui/app/status-text.ts";
import type { TranscriptSetters } from "@/ui/transcript/stream/setters.ts";

export interface PromptHookGateDeps {
  /** The config in force when the prompt is sent — a directory move replaces it. */
  currentConfig: () => UserConfig;
  setTranscript: TranscriptSetters["setTranscript"];
}

export type PromptHookGate = (
  text: string,
  run: (additionalContext: string[]) => Promise<void>,
) => Promise<boolean>;

// Every prompt the MAIN conversation sends passes here when it is sent: hooks
// fire once, a block surfaces in the transcript instead of reaching the model,
// and the hook context rides in with the prompt. A prompt typed while a turn runs
// is screened at Enter instead (`prompt-screening.ts`); what nothing screened when
// it queued is screened on its own when it leaves (`screenQueuedPrompts`). Steers
// to a viewed agent stay outside.
export function createPromptHookGate(deps: PromptHookGateDeps): PromptHookGate {
  const { currentConfig, setTranscript } = deps;
  return async (text, run) => {
    const hookResult = await screenUserPrompt(currentConfig(), text);
    for (const warning of hookResult.warnings) {
      setTranscript((entries) => [
        ...entries,
        { id: nextTranscriptId("hook"), kind: "system", text: warning },
      ]);
    }
    if (hookResult.blocked) {
      const id = nextTranscriptId("hook");
      setTranscript((t) => [
        ...t,
        {
          id,
          kind: "system",
          text: `prompt blocked by hook: ${formatHookOutcome(hookResult.blocking)}`,
        },
      ]);
      return false;
    }
    await run(hookResult.additionalContext);
    return true;
  };
}

/** A selected prompt after its UserPromptSubmit hooks ran: delivered with their context, or blocked. */
export type ScreenedPrompt = { under: ScreeningFingerprint } & (
  | { entry: QueuedMessage; blocked: false; additionalContext: string[] }
  | { entry: QueuedMessage; blocked: true }
);

export function screeningsFresh(
  screened: readonly ScreenedPrompt[],
  fresh: ScreeningFingerprint,
): boolean {
  return screened.every((prompt) => !screeningStale(prompt.under, fresh));
}

/**
 * Each selected prompt's UserPromptSubmit answer, in queue order. A prompt that
 * passed at Enter carries that answer; any other runs the hooks on its own text
 * now, as a prompt sent on its own is screened. Both ways queued input leaves the
 * queue use it: a running turn taking it in and a promotion after a turn. Null
 * once the caller stops owning the conversation, so nothing it screened is acted on.
 */
export async function screenQueuedPrompts(
  selected: readonly QueuedMessage[],
  promptHookGate: PromptHookGate,
  isCurrent: () => boolean,
  readScreening: () => ScreeningFingerprint,
): Promise<ScreenedPrompt[] | null> {
  const screened: ScreenedPrompt[] = [];
  const stillFresh = (): boolean => isCurrent() && screeningsFresh(screened, readScreening());
  for (const entry of selected) {
    if (!stillFresh() || entry.screening?.state === "pending") return null;
    const under = entry.screening?.state === "passed" ? entry.screening.under : readScreening();
    if (screeningStale(under, readScreening())) return null;
    if (entry.screening?.state === "passed") {
      screened.push({
        entry,
        under,
        blocked: false,
        additionalContext: [...entry.screening.additionalContext],
      });
      continue;
    }
    let additionalContext: string[] = [];
    const passed = await promptHookGate(entry.expanded, async (context) => {
      additionalContext = context;
    });
    screened.push(
      passed
        ? { entry, under, blocked: false, additionalContext }
        : { entry, under, blocked: true },
    );
    if (!stillFresh()) return null;
  }
  return stillFresh() ? screened : null;
}
