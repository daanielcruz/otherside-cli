import { hasRemoteAudience } from "@/backend/app/remote-audience.ts";
import {
  clearAuth,
  decodeUserId,
  forceRefreshAuth,
  isRefreshRejected,
  loadAuth,
  loadFreshAuth,
} from "@/backend/shared/auth.ts";
import type { Device } from "@/backend/shared/device.ts";
import { type RealtimeChannel, subscribeChannel } from "@/backend/shared/realtime.ts";
import { probeAuth, type RemoteSessionEnd } from "@/backend/shared/session-crypto.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import { computeBackoffDelayMs, type SyncClock } from "./backoff.ts";
import {
  type CancelQueuedMessageHandler,
  type IncomingMessageHandler,
  type IncomingSyncState,
  type QueuedMessageHandler,
  readIncomingEvents,
} from "./rails/incoming.ts";
import type { SyncRunOwner } from "./run-owner.ts";
import { notifyRemoteInvalidated } from "./status.ts";

export const SAFETY_NET_JOINED_MS = 60_000;
export const SAFETY_NET_UNJOINED_MS = 5_000;

export interface SyncReader {
  startRoomJoin(): void;
  onRegistered(): void;
  requestRead(): void;
  stop(): void;
}

export function createSyncReader(deps: {
  owner: SyncRunOwner;
  device: Device;
  session: Session;
  broker: Broker;
  sessionKey: Uint8Array;
  clock: SyncClock;
  getAccessToken: () => string;
  setAccessToken: (token: string) => void;
  isRegistered: () => boolean;
  onIncomingMessage?: IncomingMessageHandler | undefined;
  onQueuedMessage?: QueuedMessageHandler | undefined;
  onCancelQueuedMessage?: CancelQueuedMessageHandler | undefined;
  onNotFound: () => void;
  onTerminalEnd: (end: RemoteSessionEnd) => void;
  onUnauthorized: (status: 401 | 403) => void;
}): SyncReader {
  const {
    owner,
    device,
    session,
    broker,
    sessionKey,
    clock,
    getAccessToken,
    setAccessToken,
    isRegistered,
    onIncomingMessage,
    onQueuedMessage,
    onCancelQueuedMessage,
    onNotFound,
    onTerminalEnd,
    onUnauthorized,
  } = deps;
  const { sessionId, userId } = owner;

  const incomingState: IncomingSyncState = {
    cursorTs: null,
    processed: new Set(),
    ratchet: new Map(),
    watermark: new Map(),
  };

  let eventsChannel: RealtimeChannel | null = null;
  let eventsRoomJoined = false;
  let hadFailedJoin = false;
  let joinAttempt = 0;
  let joinRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let safetyStarted = false;
  let safetyCadenceMs: number | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  let readInFlight = false;
  let readQueued = false;
  let readNotBeforeMs = 0;
  let stopped = false;

  const clearJoinRetryTimer = (): void => {
    if (joinRetryTimer === null) return;
    clock.clearTimeout(joinRetryTimer);
    joinRetryTimer = null;
  };

  const clearSafetyTimer = (): void => {
    if (safetyTimer === null) return;
    clock.clearTimeout(safetyTimer);
    safetyTimer = null;
    safetyCadenceMs = null;
  };

  const syncSafetyNet = (): void => {
    if (!safetyStarted || stopped || !owner.isLive()) return;
    const desiredMs = eventsRoomJoined ? SAFETY_NET_JOINED_MS : SAFETY_NET_UNJOINED_MS;
    if (safetyCadenceMs === desiredMs && safetyTimer !== null) return;
    clearSafetyTimer();
    safetyCadenceMs = desiredMs;
    safetyTimer = clock.setTimeout(() => {
      safetyTimer = null;
      safetyCadenceMs = null;
      if (stopped || !owner.isLive()) return;
      syncSafetyNet();
      requestRead();
    }, desiredMs);
  };

  const runReadOnce = async (allowAuthRetry: boolean): Promise<boolean> => {
    const fresh = await loadFreshAuth();
    if (stopped || !owner.isLive() || !isRegistered()) return false;
    if (!fresh) {
      if (isRefreshRejected()) {
        clearAuth();
        notifyRemoteInvalidated();
        onUnauthorized(401);
      } else if (!loadAuth()) {
        onUnauthorized(401);
      }
      return false;
    }
    if (decodeUserId(fresh.accessToken) !== userId) {
      onUnauthorized(401);
      return false;
    }
    setAccessToken(fresh.accessToken);

    const result = await readIncomingEvents({
      device,
      session,
      sessionId,
      isLive: () => !stopped && owner.isLive(),
      signal: owner.signal,
      accessToken: getAccessToken(),
      sessionKey,
      broker,
      state: incomingState,
      onIncomingMessage,
      onQueuedMessage,
      onCancelQueuedMessage,
    });
    if (stopped || !owner.isLive()) return false;

    if (result.kind === "ok") return true;
    if (result.kind === "not_found") {
      onNotFound();
      return false;
    }
    if (result.kind === "ended") {
      onTerminalEnd(result.end);
      return false;
    }
    if (result.kind === "retryable") {
      if (result.retryAfterMs !== undefined) {
        readNotBeforeMs = Math.max(readNotBeforeMs, clock.now() + result.retryAfterMs);
      }
      return false;
    }
    if (result.status === 401) {
      if (!allowAuthRetry) return false;
      const forced = await forceRefreshAuth(getAccessToken());
      if (stopped || !owner.isLive()) return false;
      if (forced && decodeUserId(forced.accessToken) === userId) {
        setAccessToken(forced.accessToken);
        return runReadOnce(false);
      }
      if (
        isRefreshRejected() ||
        !loadAuth() ||
        (forced && decodeUserId(forced.accessToken) !== userId)
      ) {
        if (isRefreshRejected()) {
          clearAuth();
          notifyRemoteInvalidated();
        }
        onUnauthorized(401);
      }
      return false;
    }

    const tokenAccepted = await probeAuth(getAccessToken());
    if (stopped || !owner.isLive()) return false;
    if (tokenAccepted === false) onUnauthorized(403);
    return false;
  };

  const drainReads = async (): Promise<void> => {
    try {
      while (!stopped && owner.isLive() && isRegistered()) {
        if (clock.now() < readNotBeforeMs) break;
        readQueued = false;
        const ok = await runReadOnce(true);
        if (!ok || !readQueued) break;
      }
    } finally {
      readInFlight = false;
    }
  };

  const requestRead = (): void => {
    if (stopped || !owner.isLive() || !isRegistered()) return;
    if (clock.now() < readNotBeforeMs) return;
    if (readInFlight) {
      readQueued = true;
      return;
    }
    readInFlight = true;
    void drainReads();
  };

  const joinEventsRoom = async (): Promise<void> => {
    if (stopped || !owner.isLive()) return;
    try {
      const ch = await subscribeChannel({
        topic: `session:${sessionId}:events`,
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
        onEventsAppended: (payload) => {
          if (stopped || !owner.isLive()) return;
          if (typeof payload.session_id === "string" && payload.session_id !== sessionId) return;
          if (
            typeof payload.sender_device_id === "string" &&
            payload.sender_device_id === device.id
          ) {
            return;
          }
          requestRead();
        },
        onReconnect: () => {
          if (stopped || !owner.isLive()) return;
          eventsRoomJoined = true;
          syncSafetyNet();
          requestRead();
        },
        onConnectionState: (connected) => {
          if (stopped || !owner.isLive()) return;
          if (!connected) {
            eventsRoomJoined = false;
            syncSafetyNet();
          }
        },
      });
      if (stopped || !owner.isLive()) {
        ch.close();
        return;
      }
      eventsChannel = ch;
      joinAttempt = 0;
      eventsRoomJoined = ch.connected;
      syncSafetyNet();
      if (hadFailedJoin && isRegistered()) {
        hadFailedJoin = false;
        requestRead();
      }
    } catch {
      if (stopped || !owner.isLive() || !hasRemoteAudience() || !loadAuth()) return;
      eventsRoomJoined = false;
      hadFailedJoin = true;
      syncSafetyNet();
      clearJoinRetryTimer();
      const delayMs = computeBackoffDelayMs({
        attempt: joinAttempt,
        random: () => clock.random(),
      });
      joinAttempt += 1;
      joinRetryTimer = clock.setTimeout(() => {
        joinRetryTimer = null;
        void joinEventsRoom();
      }, delayMs);
    }
  };

  return {
    startRoomJoin() {
      void joinEventsRoom();
    },
    onRegistered() {
      if (stopped || !owner.isLive()) return;
      safetyStarted = true;
      syncSafetyNet();
      requestRead();
    },
    requestRead,
    stop() {
      stopped = true;
      eventsRoomJoined = false;
      clearJoinRetryTimer();
      clearSafetyTimer();
      if (eventsChannel) {
        eventsChannel.close();
        eventsChannel = null;
      }
    },
  };
}
