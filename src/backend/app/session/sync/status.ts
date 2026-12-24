import { syncPeersWithBackend } from "@/backend/app/peers.ts";
import {
  getRemoteSyncRetryAt,
  getRemoteSyncStatus,
  notifyRemoteInvalidated as publishRemoteInvalidated,
  setRemoteSyncRetryAt,
  setRemoteSyncStatus,
  subscribeRemoteInvalidated,
  subscribeRemoteSyncRetryAt,
  subscribeRemoteSyncStatus,
} from "@/kernel/channels/remote-sync.ts";
import type { RemoteSyncStatus } from "@/kernel/std/types/remote-sync-status.ts";

export type { RemoteSyncStatus };
export {
  getRemoteSyncRetryAt,
  getRemoteSyncStatus,
  setRemoteSyncRetryAt,
  subscribeRemoteInvalidated,
  subscribeRemoteSyncRetryAt,
  subscribeRemoteSyncStatus,
};

export function notifyRemoteInvalidated(): void {
  publishRemoteInvalidated();
}

export function markRemoteUnauthorized(status: number): void {
  setSyncStatus("disconnected");
  if (status === 403) {
    void syncPeersWithBackend()
      .then(notifyRemoteInvalidated)
      .catch(() => {});
  }
}

export function setSyncStatus(status: RemoteSyncStatus): void {
  setRemoteSyncStatus(status);
}
