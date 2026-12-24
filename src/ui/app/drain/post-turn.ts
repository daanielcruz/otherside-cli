import { isLocalCommandInput } from "@/commands/dispatch.ts";
import { getQueueMessages } from "@/store/index.ts";
import type { QueuedMessage, ScreeningFingerprint } from "@/store/queue-store/index.ts";
import { hasStaleScreening, withoutScreening } from "@/ui/app/dispatch/prompt-screening.ts";

export interface TurnContinuation {
  nextText: string | null;
  entries?: readonly QueuedMessage[];
}

// Selection does not deliver input. Only acceptance acknowledges this snapshot.
export function createPostTurnDrain(
  readScreening: () => ScreeningFingerprint,
): () => TurnContinuation {
  return () => {
    const entries = batchAtHead(getQueueMessages(), readScreening());
    return {
      nextText: entries.length > 0 ? entries.map((entry) => entry.expanded).join("\n") : null,
      ...(entries.length > 0 ? { entries } : {}),
    };
  };
}

/**
 * What one promotion sends, read from the head of the queue. A command or a shell line goes alone, and
 * so does a prompt whose screening went stale, which is screened again on its way
 * out. Otherwise the prompts that follow go together until one that has to wait
 * for a turn of its own: a command, a shell line, a stale screening, or a prompt
 * with an `@` in it, which may lead a batch but never joins one. A prompt whose
 * hooks are still running holds itself and everything behind it.
 */
function batchAtHead(
  queue: readonly QueuedMessage[],
  fresh: ScreeningFingerprint,
): QueuedMessage[] {
  const batch: QueuedMessage[] = [];
  for (const entry of queue) {
    if (entry.screening?.state === "pending") break;
    const stale = hasStaleScreening(entry, fresh);
    const goesAlone = stale || entry.spoken !== undefined || isLocalCommandInput(entry.expanded);
    if (batch.length === 0) {
      batch.push(stale ? withoutScreening(entry) : entry);
      if (goesAlone) break;
      continue;
    }
    const screenedChain = batch.at(-1)?.screening?.state === "passed";
    if (goesAlone || entry.expanded.includes("@")) break;
    if (screenedChain && entry.screening?.state !== "passed") break;
    batch.push(entry);
  }
  return batch;
}
