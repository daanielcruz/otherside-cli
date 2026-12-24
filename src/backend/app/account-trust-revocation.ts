import { setRemoteEnabled } from "@/backend/app/session/state.ts";
import type { AccountTrustRevocationReason } from "@/backend/shared/account-key-store.ts";
import { withAccountTrustLock } from "@/backend/shared/account-trust-lock.ts";
import { clearRevokedAuth, currentUserId, loadAuth } from "@/backend/shared/auth.ts";
import {
  deferTrustErasure,
  eraseEnvironmentTrust,
  retryPendingTrustErasure,
} from "@/backend/shared/environment-registration.ts";
import type { BroadcastFrame } from "@/backend/shared/realtime.ts";
import { notifyRemoteInvalidated, setRemoteSyncStatus } from "@/kernel/channels/remote-sync.ts";

const REVOKE_EVENT = "revoke";

function revocationReason(value: unknown): AccountTrustRevocationReason {
  if (value === "account_reset" || value === "root_replaced") return value;
  return "unpaired";
}

/**
 * Removes every local capability that was authenticated by this account link,
 * once: a revoke event, an HTTP 410 and a socket report of the same revocation
 * all land here, and only the first one still finds the credential to end.
 */
export function revokeCurrentAccountTrust(reason: AccountTrustRevocationReason): void {
  // A tombstoned environment id is permanently dead. Remove both the id and its
  // private key before auth is cleared, so the next link advertises a fresh id
  // instead of retrying the revoked row or retaining its certificate capability.
  // The credential goes under the same lock, so no other process can store key
  // material for this account after the erasure.
  const revokedUserId = currentUserId();
  let revoked = false;
  try {
    revoked = withAccountTrustLock(() => {
      const auth = loadAuth();
      try {
        return eraseEnvironmentTrust(reason, true);
      } finally {
        if (auth && loadAuth()?.accessToken === auth.accessToken) clearRevokedAuth();
      }
    });
  } catch {
    if (revokedUserId) deferAccountTrustRevocation(revokedUserId, reason);
  }
  setRemoteEnabled(false);
  setRemoteSyncStatus("disconnected");
  if (revoked) notifyRemoteInvalidated();
}

/**
 * The lock stayed held by another process: the erasure is left durable for the
 * next start, which blocks sign-in until it finishes, and only the revoked
 * account's credential ends now. A credential for another account survives.
 */
function deferAccountTrustRevocation(userId: string, reason: AccountTrustRevocationReason): void {
  try {
    deferTrustErasure(userId, reason);
  } catch {}
  try {
    if (currentUserId() === userId) clearRevokedAuth();
  } catch {}
}

export function retryAccountTrustRevocation(): void {
  try {
    if (!retryPendingTrustErasure()) return;
    setRemoteEnabled(false);
    setRemoteSyncStatus("disconnected");
    notifyRemoteInvalidated();
  } catch {}
}

/** Applies a broker revoke only when it names this CLI environment. */
export function handleAccountTrustBroadcast(frame: BroadcastFrame, deviceId: string): boolean {
  if (frame.event !== REVOKE_EVENT) return false;
  const target =
    typeof frame.payload.cli_device_id === "string"
      ? frame.payload.cli_device_id
      : frame.payload.device_id;
  if (target !== deviceId) return false;
  revokeCurrentAccountTrust(revocationReason(frame.payload.reason));
  return true;
}
