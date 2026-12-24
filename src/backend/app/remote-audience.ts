import { listPeers } from "@/backend/app/peers.ts";
import { loadAccountKey } from "@/backend/shared/account-key-store.ts";
import type { Bytes } from "@/backend/shared/e2ee.ts";

/** One key a session key or a broadcast is wrapped to, named by the id the wrap carries. */
export interface RemoteRecipient {
  deviceId: string;
  pub: Bytes;
}

/**
 * Everyone this CLI shares its sessions with: the account key, which every
 * trusted device of the account holds, plus each device pinned by an earlier
 * per-device pairing for as long as one remains.
 */
export function remoteRecipients(): RemoteRecipient[] {
  const recipients: RemoteRecipient[] = listPeers().map((peer) => ({
    deviceId: peer.deviceId,
    pub: peer.pub,
  }));
  const accountKey = loadAccountKey();
  if (accountKey) recipients.push({ deviceId: accountKey.keyId, pub: accountKey.pub });
  return recipients;
}

/** Whether any device can read this CLI's sessions, so Remote has someone to sync to. */
export function hasRemoteAudience(): boolean {
  return remoteRecipients().length > 0;
}
