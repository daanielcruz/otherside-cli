interface PendingMetaMessage {
  owner: string;
  text: string;
}

/** One structured entry queued before the next user message opens its turn. */
export type MetaEntry =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "tool_pair";
      readonly callId: string;
      readonly toolName: string;
      readonly input: Record<string, unknown>;
      readonly result: string;
    };

export interface PendingPreTurnEntry {
  readonly owner: string;
  readonly entry: MetaEntry;
  recorded: boolean;
  /** Read by a turn being submitted: from then on it stays as it is. */
  peeked: boolean;
  /** Rides along with whatever opens the next turn, and never opens one itself. */
  background: boolean;
}

/**
 * Meta messages each session holds for its next request: what a command run during
 * a turn tells the model. Each waits under the command that wrote it, so the command
 * can take back what the model has not read yet.
 */
const pendingBySession = new Map<string, PendingMetaMessage[]>();
const pendingPreTurnBySession = new Map<string, PendingPreTurnEntry[]>();
const pendingProducers = new Map<string, Set<Promise<void>>>();

export function holdMetaMessagesUntil(sessionId: string, producer: Promise<void>): void {
  const producers = pendingProducers.get(sessionId) ?? new Set<Promise<void>>();
  producers.add(producer);
  pendingProducers.set(sessionId, producers);
  void producer
    .finally(() => {
      producers.delete(producer);
      if (producers.size === 0 && pendingProducers.get(sessionId) === producers)
        pendingProducers.delete(sessionId);
    })
    .catch(() => {});
}

export async function waitForMetaMessages(sessionId: string, timeoutMs = 5000): Promise<void> {
  const producers = pendingProducers.get(sessionId);
  if (!producers?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...producers]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function queueMetaMessages(
  sessionId: string,
  owner: string,
  texts: readonly string[],
): void {
  if (texts.length === 0) return;
  const pending = pendingBySession.get(sessionId) ?? [];
  for (const text of texts) pending.push({ owner, text });
  pendingBySession.set(sessionId, pending);
}

export function queuePreTurnMetaEntries(
  sessionId: string,
  owner: string,
  entries: readonly MetaEntry[],
): void {
  if (entries.length === 0) return;
  const pending = pendingPreTurnBySession.get(sessionId) ?? [];
  for (const entry of entries) {
    pending.push({ owner, entry, recorded: false, peeked: false, background: false });
  }
  pendingPreTurnBySession.set(sessionId, pending);
}

/**
 * Queues background entries for the next turn: they ride along with whatever opens it and
 * never open one or wake the session themselves. While the newest waiting entry is `owner`'s
 * and no turn has read it yet, `extend` rewrites that entry in place of queueing `entries`;
 * it returns null to have `entries` queued after it.
 */
export function queueBackgroundPreTurnEntries(
  sessionId: string,
  owner: string,
  entries: readonly MetaEntry[],
  extend: (newest: MetaEntry) => MetaEntry | null,
): void {
  const pending = pendingPreTurnBySession.get(sessionId) ?? [];
  const newest = pending.at(-1);
  if (newest?.owner === owner && !newest.peeked && !newest.recorded) {
    const extended = extend(newest.entry);
    if (extended !== null) {
      pending[pending.length - 1] = { ...newest, entry: extended };
      return;
    }
  }
  for (const entry of entries) {
    pending.push({ owner, entry, recorded: false, peeked: false, background: true });
  }
  pendingPreTurnBySession.set(sessionId, pending);
}

/** The entries waiting for the next turn, as a turn being submitted records them. */
export function peekPreTurnMetaEntries(sessionId: string): readonly MetaEntry[] {
  const pending = pendingPreTurnBySession.get(sessionId) ?? [];
  for (const item of pending) item.peeked = true;
  return pending.map((item) => item.entry);
}

/** Whether something waiting for the next turn is reason enough to open it. */
export function hasPreTurnMetaToOpenTurn(sessionId: string): boolean {
  return (pendingPreTurnBySession.get(sessionId) ?? []).some((item) => !item.background);
}

/** Marks the first `count` queued pre-turn entries as already persisted to the session records. */
export function markPreTurnMetaEntriesRecorded(sessionId: string, count: number): void {
  const pending = pendingPreTurnBySession.get(sessionId);
  if (!pending) return;
  const limit = Math.min(count, pending.length);
  for (let i = 0; i < limit; i += 1) {
    const item = pending[i];
    if (item) item.recorded = true;
  }
}

/** Hands every waiting pre-turn entry to the opening turn, oldest first. */
export function takePreTurnMetaEntries(sessionId: string): PendingPreTurnEntry[] {
  const pending = pendingPreTurnBySession.get(sessionId) ?? [];
  pendingPreTurnBySession.delete(sessionId);
  return pending;
}

/** Drops what `owner` queued and no request carried yet: the model never reads it. */
export function withdrawMetaMessages(sessionId: string, owner: string): void {
  const kept = (pendingBySession.get(sessionId) ?? []).filter((entry) => entry.owner !== owner);
  if (kept.length === 0) pendingBySession.delete(sessionId);
  else pendingBySession.set(sessionId, kept);
  const keptPre = (pendingPreTurnBySession.get(sessionId) ?? []).filter(
    (entry) => entry.owner !== owner,
  );
  if (keptPre.length === 0) pendingPreTurnBySession.delete(sessionId);
  else pendingPreTurnBySession.set(sessionId, keptPre);
}

/** Whether the session holds something for the model that is reason enough to wake it. */
export function hasPendingMetaMessages(sessionId: string): boolean {
  return pendingBySession.has(sessionId) || hasPreTurnMetaToOpenTurn(sessionId);
}

/** Hands every waiting meta message to the request being built, oldest first. */
export function takeMetaMessages(sessionId: string): string[] {
  const pending = pendingBySession.get(sessionId) ?? [];
  pendingBySession.delete(sessionId);
  return pending.map((entry) => entry.text);
}

/** Forgets what the session held; the conversation it was meant for is gone. */
export function discardMetaMessages(sessionId: string): void {
  pendingProducers.delete(sessionId);
  pendingBySession.delete(sessionId);
  pendingPreTurnBySession.delete(sessionId);
}
