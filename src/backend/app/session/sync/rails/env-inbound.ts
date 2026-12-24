import { loadPeer } from "@/backend/app/peers.ts";
import type { AccountKey } from "@/backend/shared/account-key.ts";
import type { CertifiedDirectory } from "@/backend/shared/certified-devices.ts";
import type { Device } from "@/backend/shared/device.ts";
import type { DeviceKind } from "@/backend/shared/device-kind.ts";
import { b64uDecodeStrict, KEY_LEN, unwrapEnvBroadcast } from "@/backend/shared/e2ee.ts";
import { decodeEnvEntries } from "./broadcast.ts";

/** Which key vouched for the sender of an env broadcast this CLI could open. */
export type EnvSenderTrust = "peer" | "account";

export interface OpenedEnvBroadcast {
  plaintext: Uint8Array;
  senderDeviceId: string;
  senderKind: DeviceKind;
  trust: EnvSenderTrust;
}

export interface EnvInboundContext {
  device: Device;
  accountKey: AccountKey | null;
  directory: CertifiedDirectory;
}

/**
 * Opens an env broadcast addressed to this CLI. The sender's public key comes
 * from a device this CLI pinned while pairing, or from the account's device list
 * when the account key verifies that device's certificate — never from a key
 * the frame or the broker supplies, so a broadcast nobody trusted cannot open.
 */
export async function openEnvBroadcast(
  raw: unknown,
  ctx: EnvInboundContext,
): Promise<OpenedEnvBroadcast | null> {
  const env = decodeEnvEntries(raw);
  if (!env || env.sender_device_id === ctx.device.id) return null;
  let salt: Uint8Array;
  try {
    salt = b64uDecodeStrict(env.salt, KEY_LEN);
  } catch {
    return null;
  }

  const pinnedEntry = env.entries.find((entry) => entry.device_id === ctx.device.id);
  const peer = pinnedEntry ? loadPeer(env.sender_device_id) : null;
  if (pinnedEntry && peer) {
    try {
      const plaintext = unwrapEnvBroadcast({
        recipientPriv: ctx.device.priv,
        senderPub: peer.pub,
        salt,
        senderDeviceId: env.sender_device_id,
        recipientDeviceId: ctx.device.id,
        wrapped: { v: 1, n: pinnedEntry.n, ct: pinnedEntry.ct },
      });
      return { plaintext, senderDeviceId: peer.deviceId, senderKind: peer.kind, trust: "peer" };
    } catch {}
  }

  const accountKey = ctx.accountKey;
  if (!accountKey) return null;
  const accountEntry = env.entries.find((entry) => entry.device_id === accountKey.keyId);
  if (!accountEntry) return null;

  const tryOpen = async (): Promise<OpenedEnvBroadcast | null> => {
    const sender = await ctx.directory.lookup(accountKey, env.sender_device_id);
    if (!sender) return null;
    try {
      const plaintext = unwrapEnvBroadcast({
        recipientPriv: accountKey.priv,
        senderPub: sender.pub,
        salt,
        senderDeviceId: env.sender_device_id,
        recipientDeviceId: accountKey.keyId,
        wrapped: { v: 1, n: accountEntry.n, ct: accountEntry.ct },
      });
      return {
        plaintext,
        senderDeviceId: sender.deviceId,
        senderKind: sender.kind,
        trust: "account",
      };
    } catch {
      return null;
    }
  };

  const opened = await tryOpen();
  if (opened) return opened;
  const refreshed = await ctx.directory.revalidate(accountKey);
  if (!refreshed) return null;
  return tryOpen();
}
