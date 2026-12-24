import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { currentUserId } from "@/backend/shared/auth.ts";
import type { Bytes } from "@/backend/shared/e2ee.ts";
import {
  b64uDecode,
  b64uEncode,
  generateDeviceKeyPair,
  randomBytes,
} from "@/backend/shared/e2ee.ts";
import { devicePath, ensureRemoteHome, installPath } from "@/backend/shared/paths.ts";
import { withFileLockSync } from "@/kernel/std/fs/file-lock.ts";
import { atomicWriteFileSync, writeFileSecure } from "@/kernel/std/fs/secure-fs.ts";

const FILE_MODE = 0o600;
const LEGACY_USER_KEY = "__legacy__";
const FINGERPRINT_BYTES = 32;
const FINGERPRINT_PATTERN = new RegExp(`^[0-9a-f]{${FINGERPRINT_BYTES * 2}}$`);

export interface Device {
  id: string;
  name: string;
  priv: Bytes;
  pub: Bytes;
  createdAt: string;
}

interface StoredDevice {
  id: string;
  name?: string;
  priv_b64: string;
  pub_b64: string;
  created_at: string;
}

interface DeviceStore {
  version: 2;
  devices: Record<string, StoredDevice>;
}

type RawStore =
  | { kind: "none" }
  | { kind: "legacy"; device: StoredDevice }
  | { kind: "v2"; store: DeviceStore };

function defaultName(): string {
  return hostname() || "cli";
}

interface StoredInstall {
  fingerprint: string;
}

function readInstallFingerprint(): string | null {
  const path = installPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredInstall> | null;
    const fingerprint = parsed?.fingerprint;
    return typeof fingerprint === "string" && FINGERPRINT_PATTERN.test(fingerprint)
      ? fingerprint
      : null;
  } catch {
    return null;
  }
}

function mintInstallFingerprint(): string {
  const fingerprint = Buffer.from(randomBytes(FINGERPRINT_BYTES)).toString("hex");
  const stored: StoredInstall = { fingerprint };
  atomicWriteFileSync(installPath(), JSON.stringify(stored, null, 2), FILE_MODE);
  return fingerprint;
}

/**
 * Names this install (its remote home) to the broker, which keeps one live
 * environment per account and fingerprint and resolves an unregistered id to
 * the row already carrying it. A value derived from the machine would let every
 * install on one computer claim one environment, so it is minted once per
 * install; the lock makes concurrent processes of the install agree on it. An
 * install that predates the record keeps its device id; its environment takes
 * the new fingerprint at the next registration and is certified again.
 */
export function deviceFingerprint(): string {
  const existing = readInstallFingerprint();
  if (existing) return existing;
  ensureRemoteHome();
  return withFileLockSync(
    installPath(),
    () => readInstallFingerprint() ?? mintInstallFingerprint(),
  );
}

function toStored(device: Device): StoredDevice {
  return {
    id: device.id,
    name: device.name,
    priv_b64: b64uEncode(device.priv),
    pub_b64: b64uEncode(device.pub),
    created_at: device.createdAt,
  };
}

function fromStored(stored: StoredDevice): Device {
  return {
    id: stored.id,
    name: stored.name || defaultName(),
    priv: b64uDecode(stored.priv_b64),
    pub: b64uDecode(stored.pub_b64),
    createdAt: stored.created_at,
  };
}

function isStoredDevice(value: unknown): value is StoredDevice {
  const candidate = value as StoredDevice | null;
  return (
    typeof candidate?.id === "string" &&
    typeof candidate?.priv_b64 === "string" &&
    typeof candidate?.pub_b64 === "string"
  );
}

function isDeviceStore(value: unknown): value is DeviceStore {
  const candidate = value as DeviceStore | null;
  return candidate?.version === 2 && typeof candidate?.devices === "object";
}

function readRawStore(): RawStore {
  const path = devicePath();
  if (!existsSync(path)) return { kind: "none" };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (isDeviceStore(parsed)) return { kind: "v2", store: parsed };
    if (isStoredDevice(parsed)) return { kind: "legacy", device: parsed };
    return { kind: "none" };
  } catch {
    return { kind: "none" };
  }
}

function persistStore(store: DeviceStore): void {
  ensureRemoteHome();
  writeFileSecure(devicePath(), JSON.stringify(store, null, 2), FILE_MODE);
}

function createDevice(): Device {
  const keyPair = generateDeviceKeyPair();
  return {
    id: crypto.randomUUID(),
    name: defaultName(),
    priv: keyPair.priv,
    pub: keyPair.pub,
    createdAt: new Date().toISOString(),
  };
}

export function loadDevice(): Device | null {
  const key = currentUserId() ?? LEGACY_USER_KEY;
  const raw = readRawStore();
  if (raw.kind === "legacy") return key === LEGACY_USER_KEY ? fromStored(raw.device) : null;
  if (raw.kind === "v2") {
    const existing = raw.store.devices[key];
    return existing ? fromStored(existing) : null;
  }
  return null;
}

/**
 * Adopt the backend's canonical environment id for this install. An install
 * whose device record was lost re-registers under a fresh id; the backend
 * resolves it to the durable row by account + install fingerprint and returns
 * the canonical id, which must replace the local one so pairings keep matching.
 */
export function adoptDeviceId(canonicalId: string): Device | null {
  const key = currentUserId() ?? LEGACY_USER_KEY;
  const raw = readRawStore();
  if (raw.kind === "legacy") {
    if (key !== LEGACY_USER_KEY) return null;
    const adopted: StoredDevice = { ...raw.device, id: canonicalId };
    persistStore({ version: 2, devices: { [key]: adopted } });
    return fromStored(adopted);
  }
  if (raw.kind !== "v2") return null;
  const existing = raw.store.devices[key];
  if (!existing) return null;
  if (existing.id === canonicalId) return fromStored(existing);
  const adopted: StoredDevice = { ...existing, id: canonicalId };
  persistStore({ version: 2, devices: { ...raw.store.devices, [key]: adopted } });
  return fromStored(adopted);
}

/** Bind the keypair approved by pairing to the account named by its issued credential. */
export function storeApprovedDevice(device: Device, canonicalId: string): Device {
  const userId = currentUserId();
  if (!userId) throw new Error("approved device requires a signed-in account");
  const raw = readRawStore();
  const devices = raw.kind === "v2" ? { ...raw.store.devices } : {};
  if (devices[LEGACY_USER_KEY]?.id === device.id) delete devices[LEGACY_USER_KEY];
  const approved = { ...device, id: canonicalId };
  devices[userId] = toStored(approved);
  persistStore({ version: 2, devices });
  return approved;
}

export function dropCurrentDevice(userId = currentUserId()): void {
  const key = userId ?? LEGACY_USER_KEY;
  const raw = readRawStore();
  if (raw.kind === "legacy") {
    const store: DeviceStore = { version: 2, devices: {} };
    persistStore(store);
    return;
  }
  if (raw.kind !== "v2") return;
  if (!(key in raw.store.devices)) return;
  const devices = { ...raw.store.devices };
  delete devices[key];
  persistStore({ version: 2, devices });
}

export function rotateDeviceKeypair(): Device | null {
  const key = currentUserId() ?? LEGACY_USER_KEY;
  const raw = readRawStore();
  if (raw.kind === "legacy") {
    if (key !== LEGACY_USER_KEY) return null;
    const keyPair = generateDeviceKeyPair();
    const rotated: StoredDevice = {
      ...raw.device,
      priv_b64: b64uEncode(keyPair.priv),
      pub_b64: b64uEncode(keyPair.pub),
    };
    persistStore({ version: 2, devices: { [key]: rotated } });
    return fromStored(rotated);
  }
  if (raw.kind !== "v2") return null;
  const existing = raw.store.devices[key];
  if (!existing) return null;
  const keyPair = generateDeviceKeyPair();
  const rotated: StoredDevice = {
    ...existing,
    priv_b64: b64uEncode(keyPair.priv),
    pub_b64: b64uEncode(keyPair.pub),
  };
  const devices = { ...raw.store.devices, [key]: rotated };
  persistStore({ version: 2, devices });
  return fromStored(rotated);
}

export function ensureDevice(): Device {
  const userId = currentUserId();
  const key = userId ?? LEGACY_USER_KEY;
  const raw = readRawStore();

  if (raw.kind === "legacy" && !userId) return fromStored(raw.device);

  const store: DeviceStore =
    raw.kind === "v2"
      ? raw.store
      : {
          version: 2,
          devices: raw.kind === "legacy" ? { [LEGACY_USER_KEY]: raw.device } : {},
        };
  const existing = store.devices[key];
  if (existing) return fromStored(existing);

  // Unscoped identities have no ownership proof; never assign them to an account.
  const device = createDevice();
  store.devices[key] = toStored(device);
  persistStore(store);
  return device;
}
