import {
  clearAuth,
  decodeUserId,
  forceRefreshAuth,
  isRefreshRejected,
  loadAuth,
  loadFreshAuth,
} from "@/backend/shared/auth.ts";
import type { Device } from "@/backend/shared/device.ts";
import {
  probeAuth,
  type RatchetCacheEntry,
  type RemoteSessionEnd,
  remoteSessionEnd,
  SESSION_NOT_FOUND_CODE,
} from "@/backend/shared/session-crypto.ts";
import type { Session } from "@/kernel/std/types/session.ts";
import { getSessionTitle, sessionTitleStore } from "@/store/session-title/index.ts";
import {
  CONFLICT_BACKOFF_MAX_MS,
  CONFLICT_BACKOFF_STEPS_MS,
  computeBackoffDelayMs,
  type SyncClock,
} from "./backoff.ts";
import { adoptSyncCursor, EMPTY_SYNC_CURSOR, resumeIndexFor, type SyncCursor } from "./cursor.ts";
import { type OutgoingSyncResult, syncOutgoingEvents } from "./rails/durable.ts";
import type { SyncRunOwner } from "./run-owner.ts";
import { setSessionTitle } from "./session-status.ts";
import { notifyRemoteInvalidated } from "./status.ts";

export const LOCAL_WRITE_POLL_MS = 2_000;
const AUTH_BACKOFF_MS = [1000, 2000, 4000, 8000] as const;
const MAX_AUTH_RETRIES = AUTH_BACKOFF_MS.length;
const SESSION_NOT_LIVE_CODE = "session_not_live";
const CONFLICT_CODE = "conflict";

export interface SyncWriter {
  start(): void;
  pushNow(): void;
  clearCursor(): void;
  hasUnsentRecords(): boolean;
  prepareFlushOnStop(wasRegistered: boolean): () => void;
  stop(): void;
}

export function createSyncWriter(deps: {
  owner: SyncRunOwner;
  device: Device;
  session: Session;
  sessionKey: Uint8Array;
  outgoingRatchet: Map<string, RatchetCacheEntry>;
  clock: SyncClock;
  getAccessToken: () => string;
  setAccessToken: (token: string) => void;
  isRegistered: () => boolean;
  onNotFound: () => void;
  onSessionNotLive: () => void;
  onTerminalEnd: (end: RemoteSessionEnd) => void;
  onUnauthorized: (status: 401 | 403) => void;
}): SyncWriter {
  const {
    owner,
    device,
    session,
    sessionKey,
    outgoingRatchet,
    clock,
    getAccessToken,
    setAccessToken,
    isRegistered,
    onNotFound,
    onSessionNotLive,
    onTerminalEnd,
    onUnauthorized,
  } = deps;
  const { sessionId, userId } = owner;

  let lastSyncedCursor: SyncCursor = adoptSyncCursor(session, sessionId);
  let outgoingSyncActive = false;
  let conflictAttempt = 0;
  let transientAttempt = 0;
  let nextRetryAtMs = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let localTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  let lastSyncedTitle = getSessionTitle();
  let pendingTitle: string | null = null;
  let titleSyncActive = false;
  let unsubscribeTitle: (() => void) | null = null;

  const clearRetryTimer = (): void => {
    if (retryTimer === null) return;
    clock.clearTimeout(retryTimer);
    retryTimer = null;
  };

  const resetRetryBackoff = (): void => {
    conflictAttempt = 0;
    transientAttempt = 0;
    nextRetryAtMs = 0;
    clearRetryTimer();
  };

  const scheduleRetry = (delayMs: number): void => {
    if (stopped || !owner.isLive()) return;
    clearRetryTimer();
    nextRetryAtMs = clock.now() + delayMs;
    retryTimer = clock.setTimeout(() => {
      retryTimer = null;
      if (stopped || !owner.isLive() || !isRegistered()) return;
      pushOutgoing();
    }, delayMs);
  };

  const sleepWithClock = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const handle = clock.setTimeout(() => resolve(), ms);
      if (stopped) {
        clock.clearTimeout(handle);
        resolve();
      }
    });

  const queueCurrentTitle = (): void => {
    if (stopped || !owner.isLive()) return;
    const title = getSessionTitle();
    pendingTitle = title && title !== lastSyncedTitle ? title : null;
  };

  const flushPendingTitle = async (): Promise<void> => {
    if (titleSyncActive || !isRegistered() || !pendingTitle || stopped || !owner.isLive()) return;
    titleSyncActive = true;
    try {
      while (isRegistered() && pendingTitle && !stopped && owner.isLive()) {
        const title = pendingTitle;
        if (!(await setSessionTitle(title, sessionId))) return;
        if (stopped || !owner.isLive()) return;
        lastSyncedTitle = title;
        queueCurrentTitle();
      }
    } finally {
      titleSyncActive = false;
    }
  };

  const hasUnsentRecords = (): boolean =>
    owner.isSessionOwned() && resumeIndexFor(session, lastSyncedCursor) < session.records.length;

  const runOutgoing = async (): Promise<void> => {
    let authAttempt = 0;
    while (!stopped && owner.isLive() && isRegistered()) {
      if (!hasUnsentRecords()) {
        resetRetryBackoff();
        return;
      }

      const fresh = await loadFreshAuth();
      if (stopped || !owner.isLive() || !isRegistered()) return;
      if (!fresh) {
        if (isRefreshRejected()) {
          clearAuth();
          notifyRemoteInvalidated();
          onUnauthorized(401);
          return;
        }
        if (!loadAuth()) {
          onUnauthorized(401);
          return;
        }
        const delayMs = computeBackoffDelayMs({
          attempt: transientAttempt,
          random: () => clock.random(),
        });
        transientAttempt += 1;
        scheduleRetry(delayMs);
        return;
      }
      if (decodeUserId(fresh.accessToken) !== userId) {
        onUnauthorized(401);
        return;
      }
      setAccessToken(fresh.accessToken);

      let result: OutgoingSyncResult;
      try {
        result = await syncOutgoingEvents({
          device,
          session,
          sessionId,
          isLive: () => !stopped && owner.isLive(),
          signal: owner.signal,
          userId,
          accessToken: getAccessToken(),
          sessionKey,
          ratchet: outgoingRatchet,
          fromIndex: resumeIndexFor(session, lastSyncedCursor),
          cursor: lastSyncedCursor,
        });
      } catch {
        if (stopped || !owner.isLive()) return;
        const delayMs = computeBackoffDelayMs({
          attempt: transientAttempt,
          random: () => clock.random(),
        });
        transientAttempt += 1;
        conflictAttempt = 0;
        scheduleRetry(delayMs);
        return;
      }
      if (stopped || !owner.isLive()) return;
      lastSyncedCursor = result.cursor;

      if (result.rejected) {
        const end = remoteSessionEnd(result.rejected);
        if (end) {
          onTerminalEnd(end);
          return;
        }
        if (result.rejected === CONFLICT_CODE) {
          const delayMs = computeBackoffDelayMs({
            attempt: conflictAttempt,
            stepsMs: CONFLICT_BACKOFF_STEPS_MS,
            maxMs: CONFLICT_BACKOFF_MAX_MS,
            jitter: false,
          });
          conflictAttempt += 1;
          transientAttempt = 0;
          scheduleRetry(delayMs);
          return;
        }
        if (result.rejected === SESSION_NOT_FOUND_CODE) {
          resetRetryBackoff();
          onNotFound();
          return;
        }
        if (result.rejected === SESSION_NOT_LIVE_CODE) {
          resetRetryBackoff();
          onSessionNotLive();
          return;
        }
        if (result.rejected === "forbidden") {
          const tokenAccepted = await probeAuth(getAccessToken());
          if (stopped || !owner.isLive()) return;
          if (tokenAccepted === false) {
            onUnauthorized(403);
            return;
          }
          resetRetryBackoff();
          onSessionNotLive();
          return;
        }
        const delayMs = computeBackoffDelayMs({
          attempt: transientAttempt,
          random: () => clock.random(),
        });
        transientAttempt += 1;
        conflictAttempt = 0;
        scheduleRetry(delayMs);
        return;
      }

      if (result.retryable) {
        const delayMs = computeBackoffDelayMs({
          attempt: transientAttempt,
          ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
          random: () => clock.random(),
        });
        transientAttempt += 1;
        conflictAttempt = 0;
        scheduleRetry(delayMs);
        return;
      }

      if (result.authStatus === null) {
        resetRetryBackoff();
        return;
      }

      if (authAttempt >= MAX_AUTH_RETRIES) {
        onUnauthorized(result.authStatus);
        return;
      }
      await sleepWithClock(AUTH_BACKOFF_MS[authAttempt] ?? 8000);
      if (stopped || !owner.isLive()) return;
      authAttempt += 1;
      const forced = await forceRefreshAuth(getAccessToken());
      if (stopped || !owner.isLive()) return;
      if (!forced) {
        if (isRefreshRejected() || !loadAuth()) {
          if (isRefreshRejected()) {
            clearAuth();
            notifyRemoteInvalidated();
          }
          onUnauthorized(result.authStatus);
          return;
        }
        const delayMs = computeBackoffDelayMs({
          attempt: transientAttempt,
          random: () => clock.random(),
        });
        transientAttempt += 1;
        scheduleRetry(delayMs);
        return;
      }
      if (decodeUserId(forced.accessToken) !== userId) {
        onUnauthorized(result.authStatus);
        return;
      }
      setAccessToken(forced.accessToken);
    }
  };

  const pushOutgoing = (): void => {
    if (stopped || !owner.isLive() || !isRegistered() || outgoingSyncActive) return;
    if (!hasUnsentRecords()) return;
    outgoingSyncActive = true;
    void runOutgoing().finally(() => {
      outgoingSyncActive = false;
    });
  };

  return {
    start() {
      unsubscribeTitle = sessionTitleStore.subscribe(() => {
        if (stopped || !owner.isLive()) return;
        queueCurrentTitle();
        void flushPendingTitle();
      });

      localTimer = clock.setInterval(() => {
        if (stopped || !owner.isLive()) {
          if (localTimer !== null) {
            clock.clearInterval(localTimer);
            localTimer = null;
          }
          return;
        }
        if (!isRegistered()) return;
        queueCurrentTitle();
        if (pendingTitle) void flushPendingTitle();
        if (!hasUnsentRecords()) return;
        if (clock.now() < nextRetryAtMs) return;
        pushOutgoing();
      }, LOCAL_WRITE_POLL_MS);
    },
    pushNow() {
      if (stopped || !owner.isLive() || !isRegistered()) return;
      queueCurrentTitle();
      if (pendingTitle) void flushPendingTitle();
      if (clock.now() >= nextRetryAtMs) pushOutgoing();
    },
    clearCursor() {
      lastSyncedCursor = EMPTY_SYNC_CURSOR;
    },
    hasUnsentRecords,
    prepareFlushOnStop(wasRegistered: boolean) {
      const shouldFlush = owner.canFlushOnStop() && wasRegistered && hasUnsentRecords();
      const flushCursor = lastSyncedCursor;
      return () => {
        if (!shouldFlush) return;
        void syncOutgoingEvents({
          device,
          session,
          sessionId,
          isLive: () => owner.isFlushLive(),
          userId,
          accessToken: getAccessToken(),
          sessionKey,
          ratchet: outgoingRatchet,
          fromIndex: resumeIndexFor(session, flushCursor),
          cursor: flushCursor,
        }).catch(() => {});
      };
    },
    stop() {
      stopped = true;
      clearRetryTimer();
      if (localTimer !== null) {
        clock.clearInterval(localTimer);
        localTimer = null;
      }
      if (unsubscribeTitle) {
        unsubscribeTitle();
        unsubscribeTitle = null;
      }
    },
  };
}
