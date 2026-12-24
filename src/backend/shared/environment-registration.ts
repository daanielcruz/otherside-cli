import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";
import {
  type AccountTrustRevocationReason,
  clearAccountKey,
  clearAllAccountKeys,
  recordAccountTrustRevocation,
} from "./account-key-store.ts";
import {
  clearAllAccountRootCandidates,
  clearCurrentAccountRootCandidates,
} from "./account-root-candidate-store.ts";
import { withAccountTrustLock } from "./account-trust-lock.ts";
import { type RegisterEnvironmentResult, RemoteApiError, registerEnvironment } from "./api.ts";
import { clearRevokedAuth, currentUserId } from "./auth.ts";
import {
  adoptDeviceId,
  type Device,
  deviceFingerprint,
  dropCurrentDevice,
  ensureDevice,
} from "./device.ts";
import { ensureRemoteHome, peerPath, peersDir, remoteHome } from "./paths.ts";
import {
  eraseAccountSessionKeys,
  eraseSessionKeys,
  migrateSessionOwners,
} from "./session-crypto.ts";

/** The account whose trust is being erased; null erases the trust of every account. */
interface PendingTrustErasure {
  userId: string | null;
  reason: AccountTrustRevocationReason;
  signOut: boolean;
}

function pendingErasurePath(): string {
  return join(remoteHome(), "pending_trust_erasure.json");
}

function parsePendingErasure(raw: string): PendingTrustErasure | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value !== "object" ||
      value === null ||
      !("userId" in value) ||
      (typeof value.userId !== "string" && value.userId !== null) ||
      !("signOut" in value) ||
      typeof value.signOut !== "boolean" ||
      !("reason" in value) ||
      (value.reason !== "unpaired" &&
        value.reason !== "account_reset" &&
        value.reason !== "root_replaced")
    ) {
      return null;
    }
    return { userId: value.userId, reason: value.reason, signOut: value.signOut };
  } catch {
    return null;
  }
}

/** A record that cannot name its account fails closed: it erases every account's trust. */
function readPendingErasure(): PendingTrustErasure | null {
  if (!existsSync(pendingErasurePath())) return null;
  return (
    parsePendingErasure(readFileSync(pendingErasurePath(), "utf8")) ?? {
      userId: null,
      reason: "unpaired",
      signOut: false,
    }
  );
}

function writePendingErasure(pending: PendingTrustErasure): void {
  ensureRemoteHome();
  atomicWriteFileSync(pendingErasurePath(), JSON.stringify(pending), 0o600);
}

/** Removes one account's pinned peers, or every account's; a failed file fails the erase after the rest. */
function erasePeers(userId: string | null): void {
  if (!existsSync(peersDir())) return;
  let failure: unknown = null;
  for (const file of readdirSync(peersDir())) {
    if (!file.endsWith(".json")) continue;
    try {
      const path = peerPath(file.slice(0, -5));
      if (userId !== null) {
        const peer = JSON.parse(readFileSync(path, "utf8")) as { userId?: string };
        if (peer.userId !== userId) continue;
      }
      rmSync(path, { force: true });
    } catch (error) {
      failure = error;
    }
  }
  if (failure !== null) throw failure;
}

function finishTrustErasure(pending: PendingTrustErasure, recorded = true): boolean {
  let complete = recorded;
  const attempt = (erase: () => void): void => {
    try {
      erase();
    } catch {
      complete = false;
    }
  };
  const { userId } = pending;
  try {
    attempt(migrateSessionOwners);
    if (userId === null) {
      attempt(clearAllAccountKeys);
      attempt(clearAllAccountRootCandidates);
      attempt(() => erasePeers(null));
      attempt(eraseSessionKeys);
    } else {
      attempt(() => clearAccountKey(userId));
      attempt(() => clearCurrentAccountRootCandidates(userId));
      attempt(() => dropCurrentDevice(userId));
      attempt(() => erasePeers(userId));
      attempt(() => eraseAccountSessionKeys(userId));
    }
  } finally {
    if (pending.signOut && userId !== null && currentUserId() === userId) {
      attempt(clearRevokedAuth);
    }
  }
  if (!complete) return false;
  if (userId !== null) attempt(() => recordAccountTrustRevocation(pending.reason, userId));
  if (complete) attempt(clearPendingTrustErasure);
  return complete;
}

/** A failed erase stays durable; the notice is committed only after every capability is gone. */
export function eraseEnvironmentTrust(
  reason: AccountTrustRevocationReason,
  signOut = false,
): boolean {
  return withAccountTrustLock(() => {
    const existing = readPendingErasure();
    if (existing && !finishTrustErasure(existing)) return false;
    const userId = currentUserId();
    if (!userId) return existing !== null;
    const pending = { userId, reason, signOut };
    let recorded = false;
    try {
      writePendingErasure(pending);
      recorded = true;
    } catch {}
    return finishTrustErasure(pending, recorded);
  });
}

/**
 * Leaves a revoked account's erasure for the next start when its lock cannot be
 * taken now. A record already naming another account widens to every account,
 * so neither erasure is lost.
 */
export function deferTrustErasure(userId: string, reason: AccountTrustRevocationReason): void {
  const existing = readPendingErasure();
  writePendingErasure(
    existing && existing.userId !== userId
      ? { userId: null, reason, signOut: false }
      : { userId, reason, signOut: true },
  );
}

export function hasPendingTrustErasure(): boolean {
  return existsSync(pendingErasurePath());
}

export function clearPendingTrustErasure(): void {
  rmSync(pendingErasurePath(), { force: true });
}

export function retryPendingTrustErasure(): boolean {
  return withAccountTrustLock(() => {
    const pending = readPendingErasure();
    return pending ? finishTrustErasure(pending) : false;
  });
}

/** Register the current account's device, replacing rejected identities and adopting canonical ids. */
export async function registerEnvironmentIdentity(
  onConflict: () => void = () => {
    if (!eraseEnvironmentTrust("unpaired"))
      throw new Error("account trust erasure is incomplete; restart to retry");
  },
): Promise<Device> {
  const userId = currentUserId();
  const assertAccount = () => {
    if (!userId || currentUserId() !== userId) {
      throw new RemoteApiError(
        "account_changed",
        "Account changed during registration — retry",
        "",
      );
    }
  };
  assertAccount();
  const device = ensureDevice();
  const fingerprintHash = deviceFingerprint();
  let registeredDevice = device;
  let result: RegisterEnvironmentResult;
  try {
    result = await registerEnvironment({
      id: device.id,
      device_label: device.name,
      fingerprint_hash: fingerprintHash,
      kind: "cli",
    });
  } catch (error) {
    assertAccount();
    if (!(error instanceof RemoteApiError) || error.code !== "conflict") throw error;
    onConflict();
    registeredDevice = ensureDevice();
    result = await registerEnvironment({
      device_label: registeredDevice.name,
      fingerprint_hash: fingerprintHash,
      kind: "cli",
    });
  }
  assertAccount();
  if (result.environment_id && result.environment_id !== registeredDevice.id) {
    return adoptDeviceId(result.environment_id) ?? registeredDevice;
  }
  return registeredDevice;
}
