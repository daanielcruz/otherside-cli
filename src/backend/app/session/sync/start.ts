import {
  ACCOUNT_KEY_OFFER_EVENT,
  adoptOfferedAccountKey,
} from "@/backend/app/account-key-offer.ts";
import { handleAccountTrustBroadcast } from "@/backend/app/account-trust-revocation.ts";
import { registerDeviceEnvironment } from "@/backend/app/peers.ts";
import { hasRemoteAudience } from "@/backend/app/remote-audience.ts";
import { loadAccountKey } from "@/backend/shared/account-key-store.ts";
import { RemoteApiError } from "@/backend/shared/api.ts";
import {
  clearAuth,
  decodeUserId,
  isRefreshRejected,
  loadAuth,
  loadFreshAuth,
} from "@/backend/shared/auth.ts";
import { createCertifiedDirectory } from "@/backend/shared/certified-devices.ts";
import { CortexApiError, DEVICE_REVOKED_CODE } from "@/backend/shared/cortex.ts";
import type { Device } from "@/backend/shared/device.ts";
import {
  type BroadcastFrame,
  type RealtimeChannel,
  subscribeChannel,
} from "@/backend/shared/realtime.ts";
import {
  bindSessionOwner,
  ensureSessionKey,
  hasRemoteDeletionMarker,
  persistRemoteDeletionMarker,
  type RatchetCacheEntry,
  type RemoteSessionEnd,
  SESSION_DELETED_CODE,
  sendEncryptedEvent,
} from "@/backend/shared/session-crypto.ts";
import {
  type BackgroundTaskState,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import { REAL_SYNC_CLOCK, type SyncClock } from "./backoff.ts";
import { isRemoteSyncSuspended, suspendRemoteSync } from "./bootstrap.ts";
import { bgCompletionStatus, setActiveEnvEmitter, setActivePushEmitter } from "./events.ts";
import { createSyncHeartbeatLoop } from "./heartbeat-loop.ts";
import { createBroadcasters } from "./rails/broadcasters.ts";
import type {
  CancelQueuedMessageHandler,
  IncomingMessageHandler,
  QueuedMessageHandler,
} from "./rails/durable.ts";
import { openEnvBroadcast } from "./rails/env-inbound.ts";
import {
  attachWorkflowProgress,
  WORKFLOW_PROGRESS_EVENT,
  WORKFLOW_PROGRESS_OP,
  type WorkflowProgressFeed,
  type WorkflowProgressSource,
} from "./rails/workflow-progress.ts";
import { createSyncReader } from "./reader.ts";
import { createSyncRegistration } from "./registration.ts";
import { createSyncRunOwner } from "./run-owner.ts";
import { patchSessionRow, sessionModelFields } from "./session-api.ts";
import {
  disconnectSessionRow,
  setActiveSyncSessionId,
  setSessionRegistered,
} from "./session-status.ts";
import { markRemoteUnauthorized, notifyRemoteInvalidated, setSyncStatus } from "./status.ts";
import { createSyncWriter } from "./writer.ts";

const DEC = new TextDecoder();
const PRESENCE_EVENT = "presence";

export interface StartFailureInfo {
  retryAfterMs?: number;
}

export interface SyncHandle {
  readonly sessionId: string;
  isEnded(): boolean;
  stop(): void;
}

function isTerminalEnvironmentError(err: unknown): boolean {
  if (!loadAuth() || isRefreshRejected()) return true;
  if (err instanceof RemoteApiError) {
    return err.code === DEVICE_REVOKED_CODE || err.code === "unauthorized";
  }
  if (err instanceof CortexApiError) {
    return err.code === DEVICE_REVOKED_CODE || err.code === "unauthorized";
  }
  return false;
}

function retryAfterFromError(err: unknown): number | undefined {
  if (err instanceof RemoteApiError || err instanceof CortexApiError) {
    return err.retryAfterMs;
  }
  return undefined;
}

export async function startSync(
  device: Device,
  session: Session,
  broker: Broker,
  opts?: {
    onIncomingMessage?: IncomingMessageHandler;
    onQueuedMessage?: QueuedMessageHandler;
    onCancelQueuedMessage?: CancelQueuedMessageHandler;
    workflowProgress?: WorkflowProgressSource;
    clock?: SyncClock;
    onStartFailure?: (info: StartFailureInfo) => void;
  },
): Promise<SyncHandle | null> {
  const sessionId = session.id;
  const clock = opts?.clock ?? REAL_SYNC_CLOCK;

  if (!hasRemoteAudience()) return null;
  if (isRemoteSyncSuspended()) return null;
  if (hasRemoteDeletionMarker(sessionId)) {
    setSessionRegistered(false);
    suspendRemoteSync(SESSION_DELETED_CODE, sessionId);
    setSyncStatus("disconnected");
    return null;
  }

  const auth = await loadFreshAuth();
  if (session.id !== sessionId) return null;
  if (!auth) {
    if (isRefreshRejected()) {
      clearAuth();
      notifyRemoteInvalidated();
      setSyncStatus("disconnected");
      return null;
    }
    if (!loadAuth()) {
      setSyncStatus("disconnected");
      return null;
    }
    setSyncStatus("connecting");
    opts?.onStartFailure?.({});
    return null;
  }

  const userId = decodeUserId(auth.accessToken);
  if (!userId || !bindSessionOwner(sessionId, userId)) {
    suspendRemoteSync(!userId ? "missing_user_id" : "session_owner_mismatch", sessionId);
    setSyncStatus("disconnected");
    return null;
  }

  const owner = createSyncRunOwner({ session, sessionId, userId });
  owner.setStatus("connecting");
  owner.setRetryAt(null);
  setActiveSyncSessionId(sessionId);

  let accessToken = auth.accessToken;
  const getAccessToken = (): string => accessToken;
  const setAccessToken = (next: string): void => {
    accessToken = next;
  };

  try {
    device = await registerDeviceEnvironment();
    if (!owner.isLive()) return null;
  } catch (err) {
    if (!owner.isLive()) return null;
    if (isTerminalEnvironmentError(err)) {
      if (isRefreshRejected()) {
        clearAuth();
        notifyRemoteInvalidated();
      }
      owner.markEnded();
      owner.releaseSharedState();
      return null;
    }
    const retryAfterMs = retryAfterFromError(err);
    owner.markEnded();
    owner.releaseSharedState({ keepConnecting: true });
    opts?.onStartFailure?.(retryAfterMs !== undefined ? { retryAfterMs } : {});
    return null;
  }

  if (!owner.isLive()) return null;
  const sessionKey = ensureSessionKey(sessionId);
  const outgoingRatchet = new Map<string, RatchetCacheEntry>();

  const deliverEvent = (eventType: string, plaintext: string) =>
    !owner.isLive()
      ? Promise.resolve({ kind: "rejected", detail: "account_changed" } as const)
      : sendEncryptedEvent({
          device,
          session,
          sessionId,
          userId,
          accessToken: getAccessToken(),
          sessionKey,
          ratchet: outgoingRatchet,
          eventType,
          plaintext,
          signal: owner.signal,
        });
  const sendEvent = (eventType: string, plaintext: string): Promise<void> =>
    deliverEvent(eventType, plaintext).then(() => {});

  let channel: RealtimeChannel | null = null;
  const broadcasters = createBroadcasters(() => channel, device, session, broker, sessionId);
  let workflowFeed: WorkflowProgressFeed | null = null;
  let sessionClosed = false;

  const directory = createCertifiedDirectory();
  const openInbound = (raw: unknown) =>
    openEnvBroadcast(raw, { device, accountKey: loadAccountKey(), directory });

  let onPhonePresence: (() => void) | null = null;
  let onEnvReconnect: (() => void) | null = null;
  let onAccountKeyAdopted: ((key: { deviceId: string; pub: Uint8Array }) => Promise<void>) | null =
    null;
  let stopAllSubsystems: (() => void) | null = null;

  const endSilently = (): void => {
    if (!owner.isLive()) return;
    stopAllSubsystems?.();
    owner.markEnded();
    owner.releaseSharedState();
    channel?.close();
    channel = null;
  };

  const suspendRemote = (status: 401 | 403): void => {
    if (!owner.isLive()) return;
    endSilently();
    markRemoteUnauthorized(status);
  };

  const stopDeletedRemote = (): void => {
    if (!owner.isLive()) return;
    persistRemoteDeletionMarker(sessionId);
    suspendRemoteSync(SESSION_DELETED_CODE, sessionId);
    sessionClosed = true;
    endSilently();
  };

  const endRemote = (end: RemoteSessionEnd): void => {
    if (!owner.isLive()) return;
    if (end === DEVICE_REVOKED_CODE) endSilently();
    else stopDeletedRemote();
  };

  const applyPresenceBroadcast = async (raw: unknown): Promise<void> => {
    if (!owner.isLive()) return;
    const opened = await openInbound(raw);
    if (!owner.isLive()) return;
    if (!opened || opened.senderKind !== "app") return;
    const presence = JSON.parse(DEC.decode(opened.plaintext)) as {
      kind?: string;
      online?: boolean;
    };
    if (presence.kind === "app" && presence.online) {
      onPhonePresence?.();
    }
  };

  const applyAccountKeyOffer = async (raw: unknown): Promise<void> => {
    if (!owner.isLive()) return;
    const opened = await openInbound(raw);
    if (!owner.isLive()) return;
    if (!opened || !(await adoptOfferedAccountKey({ opened, device }))) return;
    if (!owner.isLive()) return;
    const accountKey = loadAccountKey();
    if (accountKey && onAccountKeyAdopted) {
      await onAccountKeyAdopted({ deviceId: accountKey.keyId, pub: accountKey.pub });
      if (!owner.isLive()) return;
    }
    notifyRemoteInvalidated();
  };

  const handleEnvBroadcast = (frame: BroadcastFrame): void => {
    if (!owner.isLive()) return;
    if (handleAccountTrustBroadcast(frame, device.id)) {
      endSilently();
      return;
    }
    if (frame.event === ACCOUNT_KEY_OFFER_EVENT) {
      void applyAccountKeyOffer(frame.payload).catch(() => {});
      return;
    }
    if (frame.event !== PRESENCE_EVENT) return;
    void applyPresenceBroadcast(frame.payload).catch(() => {});
  };

  try {
    const subscribed = await subscribeChannel({
      topic: `user:${userId}:env`,
      accessToken: async () => {
        const freshAuth = await loadFreshAuth();
        if (freshAuth && decodeUserId(freshAuth.accessToken) !== userId) {
          throw new Error("session belongs to another account");
        }
        if (freshAuth) {
          setAccessToken(freshAuth.accessToken);
          return freshAuth.accessToken;
        }
        return getAccessToken();
      },
      onBroadcast: handleEnvBroadcast,
      onEventsAppended: () => {},
      onReconnect: () => {
        if (!channel || !owner.isLive()) return;
        onEnvReconnect?.();
      },
    });
    if (!owner.isLive()) {
      subscribed.close();
      return null;
    }
    channel = subscribed;
    broadcasters.presence(true);
  } catch {
    if (!owner.isLive()) return null;
    const terminal = !loadAuth() || !hasRemoteAudience();
    owner.markEnded();
    owner.releaseSharedState({ keepConnecting: !terminal });
    if (!terminal) opts?.onStartFailure?.({});
    return null;
  }

  void broadcasters.availableModels().catch(() => {});
  broadcasters.sessionLive("upsert");
  broadcasters.sessionStats();
  void broadcasters.providerQuota().catch(() => {});

  const writer = createSyncWriter({
    owner,
    device,
    session,
    sessionKey,
    outgoingRatchet,
    clock,
    getAccessToken,
    setAccessToken,
    isRegistered: () => registration.isRegistered(),
    onNotFound: () => registration.reseed(),
    onSessionNotLive: () => registration.reregister(),
    onTerminalEnd: endRemote,
    onUnauthorized: suspendRemote,
  });

  const reader = createSyncReader({
    owner,
    device,
    session,
    broker,
    sessionKey,
    clock,
    getAccessToken,
    setAccessToken,
    isRegistered: () => registration.isRegistered(),
    onIncomingMessage: opts?.onIncomingMessage,
    onQueuedMessage: opts?.onQueuedMessage,
    onCancelQueuedMessage: opts?.onCancelQueuedMessage,
    onNotFound: () => registration.reseed(),
    onTerminalEnd: endRemote,
    onUnauthorized: suspendRemote,
  });

  const registration = createSyncRegistration({
    owner,
    device,
    session,
    broker,
    sessionKey,
    clock,
    getAccessToken,
    setAccessToken,
    deliverEvent,
    onAnchorCleared: () => writer.clearCursor(),
    onRegistered: () => {
      workflowFeed?.onRegistered();
      reader.onRegistered();
      writer.pushNow();
    },
    onTerminalEnd: endRemote,
    onUnauthorized: suspendRemote,
    onSuspended: endSilently,
  });

  const heartbeatLoop = createSyncHeartbeatLoop({
    owner,
    device,
    session,
    broker,
    broadcasters,
    clock,
    isRegistered: () => registration.isRegistered(),
    onCompanionBecameOnline: () => workflowFeed?.onCompanionOnline(),
    onTerminalEnd: endRemote,
  });

  onPhonePresence = () => heartbeatLoop.onPhonePresenceOnline();
  onEnvReconnect = () => heartbeatLoop.onEnvReconnect();
  onAccountKeyAdopted = async (recipient) => {
    if (registration.isRegistered()) {
      await registration.shareSessionKeyWith([recipient]);
    }
  };

  setActivePushEmitter((eventType, plaintext) =>
    registration.isRegistered() && owner.isLive()
      ? sendEvent(eventType, plaintext)
      : Promise.resolve(),
  );
  setActiveEnvEmitter((plaintext) =>
    registration.isRegistered() && owner.isLive()
      ? broadcasters.agentProgress(plaintext)
      : Promise.resolve(),
  );

  workflowFeed = opts?.workflowProgress
    ? attachWorkflowProgress(opts.workflowProgress, {
        ready: () => registration.isRegistered() && owner.isLive(),
        sendLive: (payload) => {
          if (!registration.isRegistered() || !owner.isLive()) return;
          void broadcasters
            .agentProgress(JSON.stringify({ op: WORKFLOW_PROGRESS_OP, ...payload }))
            .catch(() => {});
        },
        sendSettled: async (payload) => {
          if (!owner.isLive()) return false;
          const result = await deliverEvent(WORKFLOW_PROGRESS_EVENT, JSON.stringify(payload));
          return result.kind === "delivered" || result.kind === "duplicate";
        },
      })
    : null;

  const unsubscribeBgCompletion = subscribeBackgroundTaskCompletion((task) => {
    if (!task.isBackgrounded || !registration.isRegistered() || !owner.isLive()) return;
    void sendEvent(
      "bg_completion",
      JSON.stringify({
        call_id: task.parentToolCallId,
        agent: task.agentName,
        description: task.description ?? "",
        status: bgCompletionStatus(task.status as BackgroundTaskState),
      }),
    ).catch(() => {});
  });

  let lastBrokerState = broker.read();
  const unsubscribeBroker = broker.subscribe((brokerState) => {
    if (!owner.isLive()) return;
    if (
      brokerState.provider === lastBrokerState.provider &&
      brokerState.model === lastBrokerState.model &&
      brokerState.permissionMode === lastBrokerState.permissionMode
    ) {
      return;
    }
    lastBrokerState = brokerState;

    if (!registration.isRegistered()) {
      broadcasters.sessionLive("upsert");
      return;
    }

    void patchSessionRow(
      sessionId,
      getAccessToken(),
      { ...sessionModelFields(broker) },
      owner.signal,
    ).catch(() => {});

    if (heartbeatLoop.isCompanionOpen()) {
      void broadcasters.availableModels().catch(() => {});
    }
  });

  stopAllSubsystems = () => {
    registration.stop();
    reader.stop();
    writer.stop();
    heartbeatLoop.stop();
    unsubscribeBgCompletion();
    unsubscribeBroker();
    workflowFeed?.stop();
  };

  reader.startRoomJoin();
  writer.start();
  heartbeatLoop.start();
  registration.start();

  const live = channel;

  return {
    sessionId,
    isEnded: () => owner.isEnded(),
    stop() {
      if (owner.isEnded()) return;
      const wasRegistered = registration.isRegistered();
      const wasClosed = sessionClosed;
      const flushOnStop = writer.prepareFlushOnStop(wasRegistered);

      owner.markStopped();
      stopAllSubsystems?.();
      if (!wasClosed) {
        if (wasRegistered) {
          void disconnectSessionRow(sessionId).catch(() => {});
        } else {
          try {
            broadcasters.sessionLive("end");
          } catch {}
        }
      }
      owner.releaseSharedState();
      try {
        broadcasters.presence(false);
      } catch {}
      live.close();
      channel = null;

      flushOnStop();
    },
  };
}
