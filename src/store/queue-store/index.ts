import { makeStore, type Store } from "@/kernel/std/state/make-store.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";

export interface QueuedPastedImage {
  id: number;
  data: string;
  mediaType: string;
  localPath?: string;
}

/** What would screen a prompt right now: the UserPromptSubmit hooks and the permission mode. */
export interface ScreeningFingerprint {
  hooks: string;
  permissionMode: string;
}

/**
 * A typed prompt's UserPromptSubmit answer, asked for when it was queued: still
 * running, or passed with the context the hooks added and what screened it.
 */
export type PromptScreening =
  | { state: "pending" }
  | { state: "passed"; additionalContext: readonly string[]; under: ScreeningFingerprint };

/** Metadata carried by a spoken request waiting on the session's input queue. */
export interface QueuedSpokenRequest {
  readonly requestId: string;
  readonly callerMayNotKnow: boolean;
  /** Audio/text blocks when the request carries recorded speech for an at-rest turn. */
  readonly blocks?: ContentBlock[];
  /** Prepares the at-rest spoken context before the entry opens its own turn. */
  readonly prepareAtRest: () => void;
  /** Withdraws that context if the promoted turn did not accept the entry. */
  readonly abortAtRest: () => void;
  /** Runs once the entry is delivered mid-turn into a running turn. */
  readonly onDelivered?: () => void;
  /** Runs once a promoted at-rest turn carrying this entry finishes. */
  readonly onPromotedTurnEnd?: () => void;
  /** Runs when the entry leaves the queue without reaching the model. */
  readonly onWithdrawn: () => void;
}

export interface QueuedMessage {
  id: string;
  text: string;
  expanded: string;
  blocks?: ContentBlock[];
  pastedImages?: QueuedPastedImage[];
  remotePayload?: unknown;
  /** Stamped where input outside the local prompt enters the queue; absent for input typed here. */
  origin?: "paired-device" | "voice";
  /** Present when the entry came from a spoken conversation. */
  spoken?: QueuedSpokenRequest;
  /** Absent for input nothing screened when it queued; it is screened when it leaves. */
  screening?: PromptScreening;
}

export interface QueueState {
  readonly messages: readonly QueuedMessage[];
}

const initial: QueueState = { messages: [] };

export const queueStore: Store<QueueState> = makeStore<QueueState>(initial);

export function getQueueMessages(): readonly QueuedMessage[] {
  return queueStore.getState().messages;
}

/** Whether every selected entry is still queued: none taken back to the prompt or withdrawn. */
export function isSelectionQueued(ids: readonly string[]): boolean {
  const queued = new Set(getQueueMessages().map((message) => message.id));
  return ids.every((id) => queued.has(id));
}

export function queueIdFromPayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const value = record.queueId ?? record.queue_id ?? record.id;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function removeFirstQueuedText(
  queue: readonly QueuedMessage[],
  text: string,
): readonly QueuedMessage[] {
  let removed = false;
  return queue.filter((q) => {
    const matches = q.expanded === text || q.text === text;
    if (!matches || removed) return true;
    removed = true;
    return false;
  });
}

export const queueActions = {
  push(msg: QueuedMessage): void {
    queueStore.setState((prev) => ({ messages: [...prev.messages, msg] }));
  },
  pushUnique(msg: QueuedMessage): void {
    queueStore.setState((prev) =>
      prev.messages.some((q) => q.id === msg.id) ? prev : { messages: [...prev.messages, msg] },
    );
  },
  removeById(id: string): void {
    queueStore.setState((prev) => {
      const next = prev.messages.filter((q) => q.id !== id);
      return next.length === prev.messages.length ? prev : { messages: next };
    });
  },
  removeByIds(ids: readonly string[]): void {
    const selected = new Set(ids);
    queueStore.setState((prev) => ({
      messages: prev.messages.filter((message) => !selected.has(message.id)),
    }));
  },
  /**
   * Removes a selection only as a whole: false, and the queue untouched, when any
   * selected entry already left it (taken back to the prompt, withdrawn remotely).
   */
  removeSelection(ids: readonly string[]): boolean {
    if (!isSelectionQueued(ids)) return false;
    queueActions.removeByIds(ids);
    return true;
  },
  /**
   * Records a queued prompt's screening, or with none leaves it to be screened when
   * it leaves the queue; false when the prompt already left the queue.
   */
  settleScreening(id: string, screening: PromptScreening | null): boolean {
    if (!isSelectionQueued([id])) return false;
    queueStore.setState((prev) => ({
      messages: prev.messages.map((message) => {
        if (message.id !== id) return message;
        if (screening !== null) return { ...message, screening };
        const { screening: _settled, ...unscreened } = message;
        return unscreened;
      }),
    }));
    return true;
  },
  removeFirstByText(text: string): void {
    queueStore.setState((prev) => {
      const next = removeFirstQueuedText(prev.messages, text);
      return next.length === prev.messages.length ? prev : { messages: next };
    });
  },
  replace(messages: readonly QueuedMessage[]): void {
    queueStore.setState(() => ({ messages }));
  },
  clear(): void {
    queueStore.setState((prev) => (prev.messages.length === 0 ? prev : { messages: [] }));
  },
};

export function selectQueuedText(): string {
  return queueStore
    .getState()
    .messages.map((m) => m.expanded || m.text)
    .filter((s) => s.length > 0)
    .join("\n");
}
