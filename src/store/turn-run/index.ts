import type { TurnReservation } from "@/engine/queue/runtime/turn/guard.ts";
import type { TurnFreeze } from "@/engine/queue/turn/tui-observer.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";
import type { QueuedMessage, QueuedPastedImage } from "@/store/queue-store/index.ts";

/** A queued entry a turn delivers, with the context its UserPromptSubmit hooks added ahead of it. */
export interface QueuedDelivery extends QueuedMessage {
  hookContext?: readonly string[];
}

export interface RunSubmittedTurnOptions {
  blocks?: ContentBlock[];
  additionalContext?: string[];
  /** A built-in command explicitly invoked by the user needs Workflow for this turn. */
  workflowRequested?: boolean;
  suppressUserTranscript?: boolean;
  isRemote?: boolean;
  /** Work a spoken conversation handed over: recorded as such, never run as a shell command. */
  fromVoice?: boolean;
  /** Queue identity carried onto the user record when a queued entry opens its own turn. */
  queueId?: string;
  restoreEntryId?: string;
  reservation?: TurnReservation;
  /**
   * Asked once the input's records are durable and before the turn claims its
   * generation; false refuses the input and rolls its records back.
   */
  canAccept?: () => boolean;
  /** Runs once the turn has accepted its input and claimed its generation. */
  onAccepted?: () => void;
  queuedEntries?: readonly QueuedDelivery[];
  /** Selected entries their hooks blocked: withdrawn in the write that delivers the others. */
  withdrawnEntries?: readonly QueuedMessage[];
  pastedImages?: QueuedPastedImage[];
}

export type RunSubmittedTurn = (text: string, opts?: RunSubmittedTurnOptions) => Promise<void>;

/** Runs the text as a slash command; false when it is a message. */
export type HandleSlash = (
  rawText: string,
  reservation?: TurnReservation,
  origin?: QueuedMessage["origin"],
) => boolean;

/** A prompt on its way to the model, with how it waits when it cannot go yet. */
export interface OutgoingPrompt {
  text: string;
  /** Puts the prompt at the end of the queue, recorded the way its source records queued input. */
  enqueue: () => void;
  /** What its turn carries besides the text, as a remote prompt's own blocks and origin. */
  turnOptions?: Pick<RunSubmittedTurnOptions, "blocks" | "isRemote" | "fromVoice">;
}

export type SubmitPrompt = (prompt: OutgoingPrompt) => Promise<void>;

export type OnSubmit = (text: string) => Promise<void>;

// Live-turn lifecycle handles. Owned here (module singletons) so the render
// root, the dispatch loop, and the turn/session controllers share one source of
// truth for the running turn without threading refs through props. The app
// mounts once, so a module-level handle is equivalent to a per-mount ref.
export const submittedPromptCountRef: MutableRef<number> = { current: 0 };
export const runningRef: MutableRef<boolean> = { current: false };
export const generatorActiveRef: MutableRef<boolean> = { current: false };
export const compactRunningRef: MutableRef<boolean> = { current: false };
export const turnStartedAtRef: MutableRef<number | null> = { current: null };
export const turnSeedRef: MutableRef<number> = { current: 0 };
export const freezeObserverRef: MutableRef<(() => TurnFreeze) | null> = { current: null };
export const skillAbortRef: MutableRef<AbortController | null> = { current: null };
export const runSubmittedTurnRef: MutableRef<RunSubmittedTurn> = {
  current: async () => {},
};
export const onSubmitRef: MutableRef<OnSubmit | null> = { current: null };
// Stops the live turn as the interrupt key does; false when none was running.
export const cancelTurnRef: MutableRef<() => boolean> = { current: () => false };
// Input that arrives outside the prompt (a paired device) is sent through the
// same submission as a typed prompt. Until the dispatch wires it, input waits.
export const submitPromptRef: MutableRef<SubmitPrompt> = {
  current: async (prompt) => prompt.enqueue(),
};
// Mirrors runSubmittedTurnRef: the background-resume driver is created before
// handleSlash in createDispatchLoop, so it reads the live handler through this
// ref rather than a value captured at construction time.
export const handleSlashRef: MutableRef<HandleSlash> = {
  current: () => false,
};
// Wakes post-turn promotion for input pushed onto the queue outside the prompt.
export const requestBackgroundResumeRef: MutableRef<() => void> = {
  current: () => {},
};
// Panels commit route/effort changes outside the slash path; this ref routes
// their feedback line through the same transcript writer and persistence the
// slash command uses, so both entry points read identically in the log.
export const recordPanelCommitRef: MutableRef<(commandName: string, feedback: string) => void> = {
  current: () => {},
};
