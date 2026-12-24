import {
  type AccountKey,
  certifyDevice,
  verifyDeviceCertificate,
} from "@/backend/shared/account-key.ts";
import {
  type CortexCall,
  cortexCall,
  type EnvironmentRow,
  fetchEnvironments,
  putDeviceCertificate,
} from "@/backend/shared/account-key-api.ts";
import type { Device } from "@/backend/shared/device.ts";
import { type DeviceKind, isDeviceKind } from "@/backend/shared/device-kind.ts";
import { type Bytes, b64uDecodeStrict, b64uEncode, KEY_LEN } from "@/backend/shared/e2ee.ts";

/** A device of the account whose public key the account key vouches for. */
export interface CertifiedDevice {
  deviceId: string;
  kind: DeviceKind;
  label: string;
  pub: Bytes;
}

const REFRESH_FLOOR_MS = 10_000;

function certifiedFromRow(row: EnvironmentRow, accountKey: AccountKey): CertifiedDevice | null {
  if (!isDeviceKind(row.kind)) return null;
  if (row.certificate_key_id !== accountKey.keyId) return null;
  if (!row.device_pub || !row.certificate) return null;
  let pub: Bytes;
  try {
    pub = b64uDecodeStrict(row.device_pub, KEY_LEN);
  } catch {
    return null;
  }
  const authentic = verifyDeviceCertificate({
    accountKey,
    deviceId: row.id,
    devicePub: pub,
    kind: row.kind,
    certificate: row.certificate,
  });
  return authentic ? { deviceId: row.id, kind: row.kind, label: row.device_label, pub } : null;
}

/**
 * The account's devices, keyed by environment id, holding only the rows whose
 * certificate verifies against the account key. The broker serves the list but
 * cannot add a device to it: a key it made up carries no valid certificate.
 */
export function createCertifiedDirectory(deps: { call?: CortexCall; now?: () => number } = {}) {
  const call = deps.call ?? cortexCall;
  const now = deps.now ?? Date.now;
  let devices = new Map<string, CertifiedDevice>();
  let loadedForKey: string | null = null;
  let lastRefresh = Number.NEGATIVE_INFINITY;

  const refresh = async (accountKey: AccountKey): Promise<void> => {
    lastRefresh = now();
    const rows = await fetchEnvironments(call);
    const next = new Map<string, CertifiedDevice>();
    for (const row of rows) {
      const certified = certifiedFromRow(row, accountKey);
      if (certified) next.set(certified.deviceId, certified);
    }
    devices = next;
    loadedForKey = accountKey.keyId;
  };

  return {
    /** The certified device, refreshing the list once when it is unknown or stale. */
    async lookup(accountKey: AccountKey, deviceId: string): Promise<CertifiedDevice | null> {
      if (loadedForKey !== accountKey.keyId) {
        devices = new Map();
        lastRefresh = Number.NEGATIVE_INFINITY;
      }
      const known = devices.get(deviceId);
      if (known) return known;
      if (now() - lastRefresh < REFRESH_FLOOR_MS) return null;
      await refresh(accountKey);
      return devices.get(deviceId) ?? null;
    },
    /** Forces a fresh fetch of the certified list unless refreshed within the floor. */
    async revalidate(accountKey: AccountKey): Promise<boolean> {
      if (loadedForKey === accountKey.keyId && now() - lastRefresh < REFRESH_FLOOR_MS) {
        return false;
      }
      await refresh(accountKey);
      return true;
    },
  };
}

export type CertifiedDirectory = ReturnType<typeof createCertifiedDirectory>;

/**
 * Publishes this CLI's certificate when the broker does not already hold the one
 * its current key would produce, so a key rotation or a fresh admission is
 * re-certified without rewriting an unchanged certificate on every start.
 */
export async function ensureDeviceCertified(
  device: Device,
  accountKey: AccountKey,
  call: CortexCall = cortexCall,
): Promise<void> {
  const certificate = certifyDevice({
    accountKey,
    deviceId: device.id,
    devicePub: device.pub,
    kind: "cli",
  });
  const devicePub = b64uEncode(device.pub);
  const rows = await fetchEnvironments(call);
  const own = rows.find((row) => row.id === device.id);
  const current =
    own?.certificate === certificate &&
    own.device_pub === devicePub &&
    own.certificate_key_id === accountKey.keyId;
  if (current) return;
  await putDeviceCertificate(
    { environmentId: device.id, devicePub, certificate, keyId: accountKey.keyId },
    call,
  );
}
