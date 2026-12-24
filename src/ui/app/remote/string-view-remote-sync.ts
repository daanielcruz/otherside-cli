import {
  clearRemoteDeletionMarker,
  computeBackoffDelayMs,
  ensureDevice,
  hasRemoteAudience,
  initRemoteSession,
  isRemoteEnabled,
  isRemoteSyncSuspended,
  REAL_SYNC_CLOCK,
  removeLegacyRemoteSessionState,
  resumeRemoteSync,
  type SyncClock,
  type SyncHandle,
  setRemoteSyncRetryAt,
  startSync,
  subscribeRemoteInvalidated,
  subscribeRemoteState,
  type WorkflowProgressSource,
} from "@/backend/index.ts";
import {
  listWorkflowTasks,
  subscribeWorkflowTasks,
} from "@/engine/background/workflows/runtime/store/store.ts";
import {
  appendRecord,
  nowIso,
  type Session,
  sessionMetaFromBrokerState,
} from "@/engine/session/index.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import {
  getQueueMessages,
  type QueuedMessage,
  queueActions,
  queueIdFromPayload,
} from "@/store/queue-store/index.ts";
import { runningRef, type SubmitPrompt, submitPromptRef } from "@/store/turn-run/index.ts";
import { sessionWorkflowProgress } from "@/ui/panels/workflows/remote-progress.ts";

const REMOTE_SYNC_POLL_MS = 1500;
let lastActivatedSessionId: string | null = null;

/** A message a paired device sent, as the remote sync hands it over. */
export interface RemoteMessage {
  text: string;
  blocks?: ContentBlock[];
  /** The decrypted event; queued with the message, it marks the delivery as remote. */
  payload?: unknown;
}

export interface RemoteMessageRoute {
  /** A turn, a compaction or a skill is running, so the message waits behind it. */
  isTurnLive: boolean;
  queue: (message: RemoteMessage) => void;
  submit: SubmitPrompt;
}

// Remote input goes the way typed input goes: behind a live turn it waits in the
// queue; otherwise it is submitted, which keeps it behind anything already queued
// and shows a failure in a panel instead of leaving it unhandled.
export function routeIncomingMessage(
  message: RemoteMessage,
  route: RemoteMessageRoute,
): Promise<void> {
  const enqueue = (): void => route.queue(message);
  if (route.isTurnLive) {
    enqueue();
    return Promise.resolve();
  }
  return route.submit({
    text: message.text,
    enqueue,
    turnOptions: { isRemote: true, ...(message.blocks ? { blocks: message.blocks } : {}) },
  });
}

/** Puts a message a paired device sent at the end of the queue, recorded in the session. */
export function queueRemoteMessage(session: Session, message: RemoteMessage): void {
  const { text, blocks, payload } = message;
  const queueId = queueIdFromPayload(payload);
  const msg: QueuedMessage = {
    id: queueId ?? `qr_${Date.now()}_${getQueueMessages().length}`,
    text,
    expanded: text,
    blocks: blocks ?? [{ type: "text", text }],
    remotePayload: payload,
    origin: "paired-device",
  };
  if (getQueueMessages().some((entry) => entry.id === msg.id)) return;
  queueActions.pushUnique(msg);
  void appendRecord(session, {
    type: "injection_queued",
    ts: nowIso(),
    source: "user",
    text: msg.expanded,
    queueId: msg.id,
    originalText: msg.text,
    remotePayload: payload,
  }).catch(() => {});
}

/** The session's workflow runs, read from the same store the `/workflows` panel reads. */
export function sessionWorkflowProgressSource(sessionId: string): WorkflowProgressSource {
  return {
    list: () => sessionWorkflowProgress(listWorkflowTasks(), sessionId),
    subscribe: subscribeWorkflowTasks,
  };
}

export interface RemoteSyncDeps {
  session: Session;
  broker: Broker;
  clock?: SyncClock;
}

/**
 * Keeps the session's remote sync alive for the paired companion devices:
 * boots the remote session state, starts the sync whenever remote is enabled
 * with at least one peer, routes incoming remote messages through the same
 * gate as local input, and stops the sync on deactivate.
 */
export function activateStringViewRemoteSync(deps: RemoteSyncDeps): () => void {
  const { session, broker } = deps;
  const clock = deps.clock ?? REAL_SYNC_CLOCK;
  if (lastActivatedSessionId !== null && lastActivatedSessionId !== session.id) {
    resumeRemoteSync();
  }
  lastActivatedSessionId = session.id;

  const pushRemoteQueued = (text: string, blocks?: ContentBlock[], payload?: unknown): void =>
    queueRemoteMessage(session, { text, ...(blocks ? { blocks } : {}), payload });

  // Persist the session's activation into its own transcript metadata so it
  // survives resume. Legacy pre-metadata activation files are adopted once,
  // re-homed into the transcript, and removed. A null marker suppresses
  // change-persistence until the restored value is resolved.
  let persistedRemoteEnabled: boolean | null = null;
  const source = initRemoteSession(session.id, session.records);
  if (source === "legacy" && session.records.length > 0) {
    void appendRecord(session, sessionMetaFromBrokerState(session, broker.read(), nowIso())).catch(
      () => {},
    );
  }
  if (source !== "default") removeLegacyRemoteSessionState(session.id);
  persistedRemoteEnabled = isRemoteEnabled();

  let activeSync: SyncHandle | null = null;
  let starting = false;
  let deactivated = false;
  let lastSessionId = session.id;
  let lastRemoteEnabled = isRemoteEnabled();
  let startFailureAttempt = 0;
  let nextRetryAtMs: number | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryImmediately = false;

  const clearRetryTimer = (): void => {
    if (retryTimer === null) return;
    clock.clearTimeout(retryTimer);
    retryTimer = null;
  };

  const resetStartBackoff = (clearSharedRetryAt = true): void => {
    startFailureAttempt = 0;
    nextRetryAtMs = null;
    clearRetryTimer();
    if (clearSharedRetryAt) setRemoteSyncRetryAt(null);
  };

  const scheduleStartRetry = (retryAfterMs?: number): void => {
    if (deactivated) return;
    clearRetryTimer();
    const delayMs = computeBackoffDelayMs({
      attempt: startFailureAttempt,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      random: () => clock.random(),
    });
    startFailureAttempt += 1;
    nextRetryAtMs = clock.now() + delayMs;
    setRemoteSyncRetryAt(nextRetryAtMs);
    retryTimer = clock.setTimeout(() => {
      retryTimer = null;
      nextRetryAtMs = null;
      void checkSync();
    }, delayMs);
  };

  const triggerImmediateRetry = (): void => {
    if (deactivated) return;
    resetStartBackoff();
    if (starting) {
      retryImmediately = true;
      return;
    }
    void checkSync();
  };

  const checkSync = async (): Promise<void> => {
    if (deactivated) return;
    if (starting) {
      if (session.id !== lastSessionId) retryImmediately = true;
      return;
    }
    if (session.id !== lastSessionId) {
      lastSessionId = session.id;
      resumeRemoteSync();
      resetStartBackoff();
    }
    if (isRemoteSyncSuspended()) {
      resetStartBackoff();
      if (activeSync) {
        activeSync.stop();
        activeSync = null;
      }
      return;
    }
    const enabled = isRemoteEnabled();

    if (enabled && hasRemoteAudience()) {
      if (activeSync && (activeSync.sessionId !== session.id || activeSync.isEnded())) {
        activeSync.stop();
        activeSync = null;
      }
      if (activeSync) return;
      if (nextRetryAtMs !== null && clock.now() < nextRetryAtMs) return;

      clearRetryTimer();
      nextRetryAtMs = null;
      setRemoteSyncRetryAt(null);

      const startedSessionId = session.id;
      const startResult: { failed: boolean; retryAfterMs: number | undefined } = {
        failed: false,
        retryAfterMs: undefined,
      };
      starting = true;
      retryImmediately = false;
      try {
        const handle = await startSync(ensureDevice(), session, broker, {
          clock,
          onStartFailure: (info) => {
            startResult.failed = true;
            startResult.retryAfterMs = info.retryAfterMs;
          },
          onIncomingMessage: (text, blocks, payload) => {
            void routeIncomingMessage(
              { text, ...(blocks ? { blocks } : {}), payload },
              {
                isTurnLive: runningRef.current,
                queue: (message) => queueRemoteMessage(session, message),
                submit: submitPromptRef.current,
              },
            );
          },
          onQueuedMessage: pushRemoteQueued,
          onCancelQueuedMessage: (message) => {
            const entry = getQueueMessages().find((queued) =>
              message.queueId ? queued.id === message.queueId : queued.expanded === message.text,
            );
            if (entry)
              void appendRecord(session, {
                type: "injection_dequeued",
                ts: nowIso(),
                text: entry.expanded,
                queueId: entry.id,
              }).catch(() => {});
            if (message.queueId) {
              queueActions.removeById(message.queueId);
            } else {
              queueActions.removeFirstByText(message.text);
            }
          },
          workflowProgress: sessionWorkflowProgressSource(startedSessionId),
        });
        if (deactivated) {
          handle?.stop();
        } else if (session.id !== startedSessionId) {
          handle?.stop();
          retryImmediately = true;
        } else if (handle) {
          activeSync = handle;
          resetStartBackoff(false);
        } else if (startResult.failed && !retryImmediately) {
          scheduleStartRetry(startResult.retryAfterMs);
        }
      } finally {
        starting = false;
      }
      if (!deactivated && retryImmediately) {
        retryImmediately = false;
        void checkSync();
      }
    } else {
      resetStartBackoff();
      if (activeSync) {
        activeSync.stop();
        activeSync = null;
      }
    }
  };

  // Activation changes (panel toggle, pairing, retirement) persist to the
  // transcript at the moment they happen; the birth default rides the
  // session's first pending meta instead, so untouched sessions never create
  // a transcript file just to record it.
  const persistRemoteEnabled = (): void => {
    const enabled = isRemoteEnabled();
    if (persistedRemoteEnabled === null) return;
    if (persistedRemoteEnabled === enabled) return;
    persistedRemoteEnabled = enabled;
    void appendRecord(session, sessionMetaFromBrokerState(session, broker.read(), nowIso())).catch(
      () => {},
    );
  };

  const unsubscribeState = subscribeRemoteState(() => {
    persistRemoteEnabled();
    const enabled = isRemoteEnabled();
    if (enabled !== lastRemoteEnabled) {
      lastRemoteEnabled = enabled;
      // Turning Remote on is a new request, so whatever stopped it before is asked again.
      if (enabled) {
        clearRemoteDeletionMarker(session.id);
        resumeRemoteSync();
      }
      triggerImmediateRetry();
      return;
    }
    void checkSync();
  });
  const unsubscribeInvalidated = subscribeRemoteInvalidated(() => {
    resumeRemoteSync();
    triggerImmediateRetry();
  });

  const poll = clock.setInterval(() => void checkSync(), REMOTE_SYNC_POLL_MS);
  poll.unref?.();
  void checkSync();

  return () => {
    deactivated = true;
    clock.clearInterval(poll);
    resetStartBackoff(nextRetryAtMs !== null);
    unsubscribeState();
    unsubscribeInvalidated();
    if (activeSync) {
      activeSync.stop();
      activeSync = null;
    }
  };
}
