import type { Device } from "@/backend/shared/device.ts";
import type { RemoteSessionEnd } from "@/backend/shared/session-crypto.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import type { SyncClock } from "./backoff.ts";
import type { Broadcasters } from "./rails/broadcasters.ts";
import { sendHeartbeat } from "./rails/heartbeat.ts";
import type { SyncRunOwner } from "./run-owner.ts";

export const HEARTBEAT_INTERVAL_MS = 45_000;
export const QUOTA_INTERVAL_MS = 60_000;

export interface SyncHeartbeatLoop {
  start(): void;
  isCompanionOpen(): boolean;
  onPhonePresenceOnline(): void;
  onEnvReconnect(): void;
  stop(): void;
}

export function createSyncHeartbeatLoop(deps: {
  owner: SyncRunOwner;
  device: Device;
  session: Session;
  broker: Broker;
  broadcasters: Broadcasters;
  clock: SyncClock;
  isRegistered: () => boolean;
  onCompanionBecameOnline: () => void;
  onTerminalEnd: (end: RemoteSessionEnd) => void;
}): SyncHeartbeatLoop {
  const {
    owner,
    device,
    session,
    broker,
    broadcasters,
    clock,
    isRegistered,
    onCompanionBecameOnline,
    onTerminalEnd,
  } = deps;
  const { sessionId } = owner;

  // Null means the server has not reported companion_online yet: behave as if open.
  let companionOnline: boolean | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let quotaTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const isCompanionOpen = (): boolean => companionOnline !== false;

  const broadcastCompanionSnapshots = (): void => {
    if (stopped || !owner.isLive()) return;
    broadcasters.sessionStats();
    void broadcasters.providerQuota().catch(() => {});
    void broadcasters.availableModels().catch(() => {});
  };

  const applyCompanionOnline = (next: boolean | null): boolean => {
    const turnedOnline = companionOnline === false && next === true;
    companionOnline = next;
    if (turnedOnline) {
      broadcastCompanionSnapshots();
      onCompanionBecameOnline();
    }
    return turnedOnline;
  };

  const runHeartbeatTick = async (): Promise<void> => {
    if (stopped || !owner.isLive()) return;
    if (!isRegistered()) {
      if (isCompanionOpen()) broadcasters.sessionStats();
      return;
    }
    const result = await sendHeartbeat(device, session, broker, {
      sessionId,
      isLive: () => !stopped && owner.isLive(),
      signal: owner.signal,
    });
    if (stopped || !owner.isLive()) return;
    if (result.kind === "ended") {
      onTerminalEnd(result.end);
      return;
    }
    if (result.kind === "ok") {
      const turnedOnline = applyCompanionOnline(result.companionOnline);
      if (!turnedOnline && isCompanionOpen()) {
        broadcasters.sessionStats();
      }
      return;
    }
    if (isCompanionOpen()) broadcasters.sessionStats();
  };

  return {
    start() {
      heartbeatTimer = clock.setInterval(() => {
        if (stopped || !owner.isLive()) {
          if (heartbeatTimer !== null) {
            clock.clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          return;
        }
        void runHeartbeatTick().catch(() => {});
      }, HEARTBEAT_INTERVAL_MS);

      quotaTimer = clock.setInterval(() => {
        if (stopped || !owner.isLive()) {
          if (quotaTimer !== null) {
            clock.clearInterval(quotaTimer);
            quotaTimer = null;
          }
          return;
        }
        if (!isCompanionOpen()) return;
        void broadcasters.providerQuota().catch(() => {});
        void broadcasters.availableModels().catch(() => {});
      }, QUOTA_INTERVAL_MS);
    },
    isCompanionOpen,
    onPhonePresenceOnline() {
      if (stopped || !owner.isLive()) return;
      companionOnline = true;
      broadcasters.sessionLive("upsert");
      broadcastCompanionSnapshots();
      onCompanionBecameOnline();
    },
    onEnvReconnect() {
      if (stopped || !owner.isLive()) return;
      broadcasters.presence(true);
      broadcasters.sessionLive("upsert");
      if (isCompanionOpen()) broadcastCompanionSnapshots();
    },
    stop() {
      stopped = true;
      if (heartbeatTimer !== null) {
        clock.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (quotaTimer !== null) {
        clock.clearInterval(quotaTimer);
        quotaTimer = null;
      }
    },
  };
}
