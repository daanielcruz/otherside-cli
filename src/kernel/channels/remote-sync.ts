import type { RemoteSyncStatus } from "@/kernel/std/types/remote-sync-status.ts";

let syncStatus: RemoteSyncStatus = "disconnected";
let retryAtMs: number | null = null;
const statusListeners = new Set<(status: RemoteSyncStatus) => void>();
const retryAtListeners = new Set<(retryAt: number | null) => void>();
const invalidatedListeners = new Set<() => void>();

export function getRemoteSyncStatus(): RemoteSyncStatus {
  return syncStatus;
}

export function setRemoteSyncStatus(status: RemoteSyncStatus): void {
  if (status !== "connecting" && retryAtMs !== null) {
    retryAtMs = null;
    for (const fn of retryAtListeners) fn(null);
  }
  if (status === syncStatus) return;
  syncStatus = status;
  for (const fn of statusListeners) fn(status);
}

export function getRemoteSyncRetryAt(): number | null {
  return retryAtMs;
}

export function setRemoteSyncRetryAt(next: number | null): void {
  if (next === retryAtMs) return;
  retryAtMs = next;
  for (const fn of retryAtListeners) fn(next);
}

export function subscribeRemoteSyncStatus(fn: (status: RemoteSyncStatus) => void): () => void {
  statusListeners.add(fn);
  fn(syncStatus);
  return () => {
    statusListeners.delete(fn);
  };
}

export function subscribeRemoteSyncRetryAt(fn: (retryAt: number | null) => void): () => void {
  retryAtListeners.add(fn);
  fn(retryAtMs);
  return () => {
    retryAtListeners.delete(fn);
  };
}

export function notifyRemoteInvalidated(): void {
  for (const fn of invalidatedListeners) fn();
}

export function subscribeRemoteInvalidated(fn: () => void): () => void {
  invalidatedListeners.add(fn);
  return () => {
    invalidatedListeners.delete(fn);
  };
}
