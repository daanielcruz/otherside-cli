import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve, sep } from "node:path";
import { setRemoteEnabled } from "@/backend/app/session/state.ts";
import {
  type AccountTrustRevocationReason,
  clearAllAccountKeys,
  hasAccountKey,
} from "@/backend/shared/account-key-store.ts";
import { clearAllAccountRootCandidates } from "@/backend/shared/account-root-candidate-store.ts";
import { withAccountTrustLock } from "@/backend/shared/account-trust-lock.ts";
import {
  clearRevokedAuth,
  currentUserEmail,
  currentUserId,
  decodeAuthScope,
  loadAuth,
  loadFreshAuth,
  revokeAndClearAuth,
  revokeCredential,
} from "@/backend/shared/auth.ts";
import { cortexFetch } from "@/backend/shared/cortex.ts";
import { type Device, ensureDevice, rotateDeviceKeypair } from "@/backend/shared/device.ts";
import type { Bytes } from "@/backend/shared/e2ee.ts";
import { b64uDecode, b64uEncode, uuidBytes } from "@/backend/shared/e2ee.ts";
import {
  clearPendingTrustErasure,
  eraseEnvironmentTrust,
  registerEnvironmentIdentity,
} from "@/backend/shared/environment-registration.ts";
import { ensurePeersDir, peersDir } from "@/backend/shared/paths.ts";
import { eraseSessionKeys } from "@/backend/shared/session-crypto.ts";
import { writeFileSecure } from "@/kernel/std/fs/secure-fs.ts";
import { unpair } from "./pairing-api.ts";

const FILE_MODE = 0o600;

export interface Peer {
  deviceId: string;
  userId: string;
  userEmail?: string | undefined;
  label: string;
  kind: "cli" | "app";
  pub: Bytes;
  verifiedAt: string;
  lastSeenAt?: string;
}

interface StoredPeer {
  deviceId: string;
  userId: string;
  userEmail?: string | undefined;
  label: string;
  kind: "cli" | "app";
  pub_b64: string;
  verifiedAt: string;
  lastSeenAt?: string;
}

function toStored(peer: Peer): StoredPeer {
  const stored: StoredPeer = {
    deviceId: peer.deviceId,
    userId: peer.userId,
    userEmail: peer.userEmail ?? currentUserEmail() ?? undefined,
    label: peer.label,
    kind: peer.kind,
    pub_b64: b64uEncode(peer.pub),
    verifiedAt: peer.verifiedAt,
  };
  if (peer.lastSeenAt) stored.lastSeenAt = peer.lastSeenAt;
  return stored;
}

function fromStored(stored: StoredPeer): Peer {
  const peer: Peer = {
    deviceId: stored.deviceId,
    userId: stored.userId,
    userEmail: stored.userEmail,
    label: stored.label,
    kind: stored.kind,
    pub: b64uDecode(stored.pub_b64),
    verifiedAt: stored.verifiedAt,
  };
  if (stored.lastSeenAt) peer.lastSeenAt = stored.lastSeenAt;
  return peer;
}

function confinedPeerPath(deviceId: string): string {
  const directory = resolve(peersDir());
  const path = resolve(directory, `${deviceId}.json`);
  if (!path.startsWith(`${directory}${sep}`)) throw new Error("invalid peer path");
  uuidBytes(deviceId);
  return path;
}

export function savePeer(peer: Peer): void {
  const path = confinedPeerPath(peer.deviceId);
  ensurePeersDir();
  writeFileSecure(path, JSON.stringify(toStored(peer), null, 2), FILE_MODE);
}

export function loadPeer(deviceId: string): Peer | null {
  const path = confinedPeerPath(deviceId);
  if (!existsSync(path)) return null;
  try {
    return fromStored(JSON.parse(readFileSync(path, "utf8")) as StoredPeer);
  } catch {
    return null;
  }
}

export function listPeers(userId: string | null = currentUserId()): Peer[] {
  const dir = peersDir();
  if (!existsSync(dir)) return [];
  const out: Peer[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    let peer: Peer | null;
    try {
      peer = loadPeer(entry.slice(0, -".json".length));
    } catch {
      continue;
    }
    if (!peer) continue;
    if (userId && peer.userId !== userId) continue;
    out.push(peer);
  }
  return out;
}

export function removeLocalPeerFile(deviceId: string): void {
  const path = confinedPeerPath(deviceId);
  if (!existsSync(path)) return;
  try {
    rmSync(path);
  } catch {}
}

export async function removePeer(deviceId: string): Promise<void> {
  confinedPeerPath(deviceId);
  const storedAuth = loadAuth();
  const hasDeviceCredential = !!storedAuth && decodeAuthScope(storedAuth.accessToken) === "device";
  const auth = await loadFreshAuth();
  try {
    if (auth) {
      const device = ensureDevice();
      await unpair({ cli_device_id: device.id, app_device_id: deviceId });
    }
  } catch {
    // Local unpair remains available while the backend is unreachable.
  }
  removeLocalPeerFile(deviceId);
  // A CLI that holds the account key still belongs to the account after its last
  // pinned device goes: its keypair is certified and its credential stays.
  if (listPeers().length > 0 || hasAccountKey()) return;
  rotateDeviceKeypair();
  if (hasDeviceCredential) await revokeAndClearAuth();
}

// Losing every pairing disables remote and rotates the E2EE keypair. The device
// id stays stable because it names this install's durable backend environment row.
export function retireRemotePairings(): void {
  rotateDeviceKeypair();
  setRemoteEnabled(false);
}

// Sign-out orders matter: backend unpair needs the live token, so pairings are
// released first. Every account's keys, any pending trust erasure they already
// cover and the credential then leave the disk together under the account-trust
// lock, so no other process stores key material for the account in between; the
// captured credential is revoked on the broker last.
// The stable device id keeps naming this install while its E2EE keypair rotates.
// A CLI linked to the account leaves it too: unpairing its own environment
// drops it from the account's device list along with its certificate.
export async function signOutRemote(): Promise<void> {
  const device = ensureDevice();
  const peers = listPeers(null);
  for (const peer of peers) {
    try {
      await unpair({ cli_device_id: device.id, app_device_id: peer.deviceId });
    } catch {}
    removeLocalPeerFile(peer.deviceId);
  }
  if (peers.length === 0 && hasAccountKey()) {
    try {
      await unpair({ cli_device_id: device.id });
    } catch {}
  }
  retireRemotePairings();
  const auth = loadAuth();
  withAccountTrustLock(() => {
    clearAllAccountKeys();
    clearAllAccountRootCandidates();
    eraseSessionKeys();
    clearRevokedAuth();
    clearPendingTrustErasure();
  });
  if (auth) await revokeCredential(auth);
}

export function touchPeer(deviceId: string): void {
  const peer = loadPeer(deviceId);
  if (!peer) return;
  savePeer({ ...peer, lastSeenAt: new Date().toISOString() });
}

/** Erases local capabilities bound to an environment id that can never become live again. */
export function eraseCurrentAccountTrust(reason: AccountTrustRevocationReason): void {
  const erased = eraseEnvironmentTrust(reason);
  setRemoteEnabled(false);
  if (!erased) throw new Error("account trust erasure is incomplete; restart to retry");
}

/**
 * Register this install's environment under its durable id and adopt the
 * backend's canonical id when they diverge (identity lost locally). A full
 * sign-in sees a terminal tombstone as 409; erase its capabilities and retry
 * once without an id so that identifier knowledge never becomes authority.
 */
export async function registerDeviceEnvironment(): Promise<Device> {
  return registerEnvironmentIdentity(() => eraseCurrentAccountTrust("unpaired"));
}

export async function syncPeersWithBackend(): Promise<void> {
  const auth = await loadFreshAuth();
  if (!auth) return;

  let device = ensureDevice();
  try {
    device = await registerDeviceEnvironment();
  } catch {}

  const remotePeerIds = await fetchActivePeerIds(auth.accessToken, device.id);
  if (remotePeerIds === null) return;

  for (const lp of listPeers()) {
    if (!remotePeerIds.has(lp.deviceId)) removeLocalPeerFile(lp.deviceId);
  }
}

async function fetchActivePeerIds(
  accessToken: string,
  deviceId: string,
): Promise<Set<string> | null> {
  try {
    const rows = await cortexFetch<Array<{ device_a: string; device_b: string }>>("/v1/pairings", {
      method: "GET",
      token: accessToken,
    });
    return new Set(
      rows.map((p) => (p.device_a === deviceId ? p.device_b : p.device_a)).filter(Boolean),
    );
  } catch {
    return null;
  }
}
