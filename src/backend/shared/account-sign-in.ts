import { listPeers } from "@/backend/app/peers.ts";
import { accountKeyOwners } from "@/backend/shared/account-key-store.ts";
import { withAccountTrustLock } from "@/backend/shared/account-trust-lock.ts";
import {
  currentUserEmail,
  currentUserId,
  decodeUserId,
  type RemoteAuth,
  revokeCredential,
  saveAuth,
} from "@/backend/shared/auth.ts";

import {
  hasPendingTrustErasure,
  retryPendingTrustErasure,
} from "@/backend/shared/environment-registration.ts";
import { migrateSessionOwners } from "@/backend/shared/session-crypto.ts";

export function assertAccountSignIn(userId: string): void {
  if (!userId) throw new Error("sign-in credential did not identify an account");
  if (hasPendingTrustErasure() && !retryPendingTrustErasure()) {
    throw new Error("account trust erasure is incomplete; restart to retry");
  }
  const current = currentUserId();
  const keyOwners = current ? [] : accountKeyOwners();
  const owners = current
    ? [{ userId: current, email: currentUserEmail() }]
    : keyOwners.length > 0
      ? keyOwners
      : listPeers(null).map((peer) => ({ userId: peer.userId, email: peer.userEmail }));
  if (new Set(owners.map((owner) => owner.userId)).size > 1) {
    throw new Error(
      "This CLI has keys or peers for more than one account. Sign out of this machine first to use another account.",
    );
  }
  const other = owners.find((owner) => owner.userId !== userId);
  if (!other) return;
  throw new Error(
    `This CLI belongs to ${other.email || other.userId}. Sign out of this machine first to use another account.`,
  );
}

/** Account admission and credential storage commit against the same local binding. */
export async function saveAccountSignIn(
  auth: RemoteAuth,
  revoke: () => Promise<void> = () => revokeCredential(auth),
): Promise<void> {
  try {
    withAccountTrustLock(() => {
      assertAccountSignIn(decodeUserId(auth.accessToken));
      migrateSessionOwners();
      saveAuth(auth);
    });
  } catch (error) {
    await revoke();
    throw error;
  }
}
