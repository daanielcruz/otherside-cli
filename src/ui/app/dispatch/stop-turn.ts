import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import type { Session } from "@/engine/session/index.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { freezeObserverRef } from "@/store/turn-run/index.ts";
import { activeToolsRef, currentTurnUserIdRef } from "@/store/turn-tracking/index.ts";
import {
  type ApplyInterruptionDeps,
  applyInterruptionResult,
  computeInterruptionResult,
} from "@/ui/app/dispatch/apply-interruption.ts";
import type { TranscriptEntry } from "@/ui/transcript/types.ts";

export interface InterruptedInput {
  generation: number;
  turnUserId: string;
  interruptId: string;
  marker: Message;
}

export interface TurnStop {
  session: Session;
  turnGuard: TurnGuard;
  agent: { cancel(): void };
  setters: Omit<ApplyInterruptionDeps, "session">;
  /** The transcript as the stop finds it, any interrupted thinking included. */
  entries: readonly TranscriptEntry[];
  live: { streamingText: string; committedLen: number; streamingId: string | null };
  route: { provider: string; model: string };
  showFeedback: boolean;
  /** No interruption is written while compaction owns the conversation. */
  compactRunning: boolean;
  nextId: (prefix: string) => string;
  nowIso: string;
  /** Only settlement can revoke the interrupted input and its marker. */
  prepareInputRestore: (input: InterruptedInput) => void;
  /** Aborts the turn's work the agent's own cancel does not reach. */
  abortOwnedWork: () => void;
}

/**
 * Stops the live turn. The turn's view freezes first, so whatever it streams
 * afterwards never opens a live row; then the turn and its tools are aborted and
 * no tool counts as running, so nothing can outlive the stop on screen.
 */
export function stopLiveTurn(stop: TurnStop): void {
  const frozen = freezeObserverRef.current?.();
  const partialTextRuns = frozen?.textRuns;
  const undispatchedTools = frozen?.undispatchedTools ?? [];
  const callsCommitted = activeToolsRef.current > 0 || undispatchedTools.length > 0;
  const generation = stop.turnGuard.runningGeneration;
  const turnUserId = currentTurnUserIdRef.current;

  stop.turnGuard.abort();
  stop.agent.cancel();
  stop.abortOwnedWork();
  activeToolsRef.current = 0;

  if (stop.compactRunning) {
    stop.setters.setStreamingId(null);
    stop.setters.setStreamingText("");
    stop.setters.setStreamingThinking("");
    stop.setters.setStreamingCommittedLen(0);
    return;
  }
  const interruptId = stop.nextId("interrupt");
  const result = computeInterruptionResult({
    entries: stop.entries,
    undispatchedTools,
    partialText: stop.live.streamingText,
    ...(partialTextRuns && partialTextRuns.length > 0 ? { partialTextRuns } : {}),
    committedLen: stop.live.committedLen,
    streamingId: stop.live.streamingId,
    currentTurnUserId: turnUserId,
    showFeedback: stop.showFeedback,
    partialIdFallback: stop.nextId("assistant_interrupted"),
    interruptId,
    provider: stop.route.provider,
    model: stop.route.model,
    nowIso: stop.nowIso,
  });
  const marker = result.userMessageToPush;
  if (
    marker &&
    generation !== null &&
    turnUserId !== null &&
    !callsCommitted &&
    stop.live.streamingText.trim().length === 0
  ) {
    stop.prepareInputRestore({ generation, turnUserId, interruptId, marker });
  }
  applyInterruptionResult(result, { session: stop.session, ...stop.setters });
}
