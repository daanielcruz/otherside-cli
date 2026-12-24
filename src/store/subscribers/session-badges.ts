import { getRemoteSyncStatus, subscribeRemoteSyncStatus } from "@/kernel/channels/remote-sync.ts";
import type { RemoteSyncStatus } from "@/kernel/std/types/remote-sync-status.ts";
import {
  RightNoticeKey,
  removePersistent,
  upsertPersistent,
} from "@/store/app-store/right-region-notices.ts";

/** The mode row says when a paired companion (remote) is served by this session. */
export function publishSessionBadges(remote: RemoteSyncStatus): void {
  if (remote === "disconnected") {
    removePersistent(RightNoticeKey.remote);
  } else {
    upsertPersistent({
      key: RightNoticeKey.remote,
      text: remote === "active" ? "Remote Session active" : "Remote Session connecting...",
      tone: remote === "active" ? "success" : "warning",
      lane: "statusbar",
      priority: "high",
      bold: true,
    });
  }
}

export function startSessionBadgesSubscriber(): () => void {
  const publish = (): void => publishSessionBadges(getRemoteSyncStatus());
  publish();
  return subscribeRemoteSyncStatus(publish);
}
