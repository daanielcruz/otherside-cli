import { currentUserId } from "@/backend/shared/auth.ts";
import { persistSyncedAnchor } from "@/backend/shared/session-crypto.ts";
import type { RemoteSyncStatus } from "@/kernel/std/types/remote-sync-status.ts";
import type { Session } from "@/kernel/std/types/session.ts";
import { clearActiveEmitters } from "./events.ts";
import { setActiveSyncSessionId, setSessionRegistered } from "./session-status.ts";
import { setRemoteSyncRetryAt, setSyncStatus } from "./status.ts";

let nextRunId = 0;
let activeRunId: number | null = null;

function claimRunId(): number {
  nextRunId += 1;
  activeRunId = nextRunId;
  return nextRunId;
}

function isActiveRun(runId: number): boolean {
  return activeRunId === runId;
}

function releaseRunId(runId: number): boolean {
  if (activeRunId !== runId) return false;
  activeRunId = null;
  return true;
}

export interface SyncRunOwner {
  readonly runId: number;
  readonly sessionId: string;
  readonly userId: string;
  readonly signal: AbortSignal;
  isSessionOwned(): boolean;
  ownsAccount(): boolean;
  isLive(): boolean;
  isEnded(): boolean;
  canFlushOnStop(): boolean;
  isFlushLive(): boolean;
  setStatus(status: RemoteSyncStatus): void;
  setRetryAt(retryAtMs: number | null): void;
  setRegistered(registered: boolean): void;
  persistAnchor(uuid: string | null): void;
  markEnded(): void;
  markStopped(): void;
  releaseSharedState(opts?: { keepConnecting?: boolean }): void;
}

export function createSyncRunOwner(args: {
  session: Session;
  sessionId: string;
  userId: string;
}): SyncRunOwner {
  const { session, sessionId, userId } = args;
  const runId = claimRunId();
  const controller = new AbortController();
  let stopped = false;
  let ended = false;

  const isSessionOwned = (): boolean => session.id === sessionId;
  const ownsAccount = (): boolean => currentUserId() === userId;
  const isLive = (): boolean =>
    !stopped && !ended && isSessionOwned() && ownsAccount() && isActiveRun(runId);

  return {
    runId,
    sessionId,
    userId,
    signal: controller.signal,
    isSessionOwned,
    ownsAccount,
    isLive,
    isEnded: () => stopped || ended,
    canFlushOnStop: () => !stopped && !ended && isSessionOwned() && ownsAccount(),
    isFlushLive: () => !ended && isSessionOwned() && ownsAccount(),
    setStatus(status) {
      if (!isLive()) return;
      setSyncStatus(status);
    },
    setRetryAt(retryAtMs) {
      if (!isLive()) return;
      setRemoteSyncRetryAt(retryAtMs);
    },
    setRegistered(registered) {
      if (!isLive()) return;
      setSessionRegistered(registered);
    },
    persistAnchor(uuid) {
      if (!isLive()) return;
      persistSyncedAnchor(sessionId, uuid);
    },
    markEnded() {
      ended = true;
      controller.abort();
    },
    markStopped() {
      stopped = true;
      controller.abort();
    },
    releaseSharedState(opts) {
      if (!releaseRunId(runId)) return;
      clearActiveEmitters();
      setSessionRegistered(false);
      setActiveSyncSessionId(null);
      if (opts?.keepConnecting) {
        setSyncStatus("connecting");
      } else {
        setRemoteSyncRetryAt(null);
        setSyncStatus("disconnected");
      }
    },
  };
}
