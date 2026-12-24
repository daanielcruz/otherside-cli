import { type RemoteRecipient, remoteRecipients } from "@/backend/app/remote-audience.ts";
import { loadAccountKey } from "@/backend/shared/account-key-store.ts";
import { shareSessionKey } from "@/backend/shared/api.ts";
import {
  clearAuth,
  decodeUserId,
  forceRefreshAuth,
  isRefreshRejected,
  loadAuth,
  loadFreshAuth,
} from "@/backend/shared/auth.ts";
import { ensureDeviceCertified } from "@/backend/shared/certified-devices.ts";
import type { Device } from "@/backend/shared/device.ts";
import { wrapSessionKey } from "@/backend/shared/e2ee.ts";
import {
  type DeliveryResult,
  isHttpError,
  loadSyncedAnchor,
  probeAuth,
  type RemoteSessionEnd,
  remoteSessionEnd,
} from "@/backend/shared/session-crypto.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import { computeBackoffDelayMs, type SyncClock } from "./backoff.ts";
import {
  isRemoteSyncSuspended,
  recordBootstrapFailure,
  resetBootstrapFailures,
} from "./bootstrap.ts";
import { emitQueueReset } from "./queue-drain.ts";
import type { SyncRunOwner } from "./run-owner.ts";
import { remoteSessionExists } from "./session-api.ts";
import { registerRemoteSession } from "./session-status.ts";
import { notifyRemoteInvalidated } from "./status.ts";

export interface SyncRegistration {
  isRegistered(): boolean;
  start(): void;
  reseed(): void;
  reregister(): void;
  shareSessionKeyWith(recipients: RemoteRecipient[]): Promise<void>;
  stop(): void;
}

export function createSyncRegistration(deps: {
  owner: SyncRunOwner;
  device: Device;
  session: Session;
  broker: Broker;
  sessionKey: Uint8Array;
  clock: SyncClock;
  getAccessToken: () => string;
  setAccessToken: (token: string) => void;
  deliverEvent: (eventType: string, plaintext: string) => Promise<DeliveryResult>;
  onAnchorCleared: () => void;
  onRegistered: () => void;
  onTerminalEnd: (end: RemoteSessionEnd) => void;
  onUnauthorized: (status: 401 | 403) => void;
  onSuspended: () => void;
}): SyncRegistration {
  const {
    owner,
    device,
    session,
    broker,
    sessionKey,
    clock,
    getAccessToken,
    setAccessToken,
    deliverEvent,
    onAnchorCleared,
    onRegistered,
    onTerminalEnd,
    onUnauthorized,
    onSuspended,
  } = deps;
  const { sessionId, userId } = owner;

  let registered = false;
  let inFlight = false;
  let stopped = false;
  let queueResetSent = false;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearRetryTimer = (): void => {
    if (retryTimer === null) return;
    clock.clearTimeout(retryTimer);
    retryTimer = null;
  };

  const shareSessionKeyWith = async (recipients: RemoteRecipient[]): Promise<void> => {
    if (stopped || !owner.isLive() || recipients.length === 0) return;
    const entries = recipients.map((recipient) => ({
      device_id: recipient.deviceId,
      sender_device_id: device.id,
      wrapped: wrapSessionKey({
        senderPriv: device.priv,
        peerPub: recipient.pub,
        sessionId,
        senderDeviceId: device.id,
        peerDeviceId: recipient.deviceId,
        sessionKey,
      }),
    }));
    try {
      await shareSessionKey({ session_id: sessionId, entries });
    } catch {
      // Session key sharing is retried on the next registration.
    }
  };

  const scheduleRetry = (retryAfterMs?: number): void => {
    if (stopped || !owner.isLive()) return;
    clearRetryTimer();
    const delayMs = computeBackoffDelayMs({
      attempt,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      random: () => clock.random(),
    });
    attempt += 1;
    owner.setStatus("connecting");
    owner.setRetryAt(clock.now() + delayMs);
    retryTimer = clock.setTimeout(() => {
      retryTimer = null;
      if (stopped || !owner.isLive()) return;
      void runAttempt();
    }, delayMs);
  };

  const runBootstrap = async (): Promise<boolean> => {
    const fresh = await loadFreshAuth();
    if (stopped || !owner.isLive()) return false;
    if (!fresh) {
      if (isRefreshRejected()) {
        clearAuth();
        notifyRemoteInvalidated();
        onUnauthorized(401);
        return false;
      }
      if (!loadAuth()) {
        onUnauthorized(401);
        return false;
      }
      throw new Error("auth_refresh_pending");
    }
    if (decodeUserId(fresh.accessToken) !== userId) {
      onUnauthorized(401);
      return false;
    }
    setAccessToken(fresh.accessToken);

    const hadSyncedHistory = loadSyncedAnchor(sessionId) !== null;
    const priorRowExists = hadSyncedHistory
      ? await remoteSessionExists(sessionId, getAccessToken(), owner.signal)
      : true;
    if (stopped || !owner.isLive()) return false;

    await registerRemoteSession(device, session, broker, getAccessToken(), sessionId, owner.signal);
    if (stopped || !owner.isLive()) return false;
    resetBootstrapFailures();
    owner.setRegistered(true);

    if (priorRowExists === false) {
      owner.persistAnchor(null);
      onAnchorCleared();
    }

    const accountKey = loadAccountKey();
    if (accountKey) {
      await ensureDeviceCertified(device, accountKey).catch(() => {});
      if (stopped || !owner.isLive()) return false;
    }

    await shareSessionKeyWith(remoteRecipients());
    if (stopped || !owner.isLive()) return false;

    const startResult = await deliverEvent("session_start", "{}").catch(() => null);
    if (stopped || !owner.isLive()) return false;
    if (startResult?.kind === "rejected") {
      const end = remoteSessionEnd(startResult.detail);
      if (end) {
        onTerminalEnd(end);
        return false;
      }
    }
    return true;
  };

  const runAttempt = async (): Promise<void> => {
    if (stopped || !owner.isLive() || registered || inFlight) return;
    if (isRemoteSyncSuspended()) {
      onSuspended();
      return;
    }
    clearRetryTimer();
    inFlight = true;
    owner.setStatus("connecting");
    owner.setRetryAt(null);

    try {
      const completed = await runBootstrap();
      if (!completed || stopped || !owner.isLive()) return;
      attempt = 0;
      registered = true;
      owner.setRetryAt(null);
      owner.setStatus("active");
      if (!queueResetSent) {
        queueResetSent = true;
        emitQueueReset();
      }
      onRegistered();
    } catch (err) {
      if (stopped || !owner.isLive()) return;
      const end = isHttpError(err) ? remoteSessionEnd(err.errorCode) : null;
      if (end) {
        onTerminalEnd(end);
        return;
      }
      registered = false;
      owner.setRegistered(false);

      if (isHttpError(err) && err.httpStatus === 401) {
        resetBootstrapFailures();
        const forced = await forceRefreshAuth(getAccessToken());
        if (stopped || !owner.isLive()) return;
        if (forced && decodeUserId(forced.accessToken) === userId) {
          setAccessToken(forced.accessToken);
          scheduleRetry();
          return;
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
          return;
        }
        scheduleRetry();
        return;
      }

      if (isHttpError(err) && err.httpStatus === 403) {
        const tokenAccepted = await probeAuth(getAccessToken());
        if (stopped || !owner.isLive()) return;
        if (tokenAccepted === false) {
          onUnauthorized(403);
          return;
        }
        if (tokenAccepted === true) {
          recordBootstrapFailure(`registerRemoteSession: ${err.message}`);
          if (isRemoteSyncSuspended()) {
            onSuspended();
            return;
          }
          scheduleRetry(err.retryAfterMs);
          return;
        }
        scheduleRetry(err.retryAfterMs);
        return;
      }

      resetBootstrapFailures();
      const retryAfterMs = isHttpError(err) ? err.retryAfterMs : undefined;
      scheduleRetry(retryAfterMs);
    } finally {
      inFlight = false;
    }
  };

  const triggerImmediate = (): void => {
    if (stopped || !owner.isLive()) return;
    clearRetryTimer();
    void runAttempt();
  };

  return {
    isRegistered: () => registered,
    start() {
      triggerImmediate();
    },
    reseed() {
      if (stopped || !owner.isLive()) return;
      owner.persistAnchor(null);
      onAnchorCleared();
      registered = false;
      owner.setRegistered(false);
      owner.setStatus("connecting");
      triggerImmediate();
    },
    reregister() {
      if (stopped || !owner.isLive()) return;
      registered = false;
      owner.setRegistered(false);
      owner.setStatus("connecting");
      triggerImmediate();
    },
    shareSessionKeyWith,
    stop() {
      stopped = true;
      registered = false;
      clearRetryTimer();
    },
  };
}
