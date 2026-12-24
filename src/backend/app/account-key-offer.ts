import type { OpenedEnvBroadcast } from "@/backend/app/session/sync/rails/env-inbound.ts";
import {
  type AccountKey,
  accountKeyFromPrivate,
  accountSigningPublicKey,
} from "@/backend/shared/account-key.ts";
import { type CortexCall, cortexCall, fetchAccountKey } from "@/backend/shared/account-key-api.ts";
import { hasAccountKey, saveBoundAccountKey } from "@/backend/shared/account-key-store.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import { ensureDeviceCertified } from "@/backend/shared/certified-devices.ts";
import type { Device } from "@/backend/shared/device.ts";
import { b64uDecodeStrict, constantTimeEqual, KEY_LEN, uuidBytes } from "@/backend/shared/e2ee.ts";

/** The env event a pinned companion app uses to hand an earlier-paired CLI the account key. */
export const ACCOUNT_KEY_OFFER_EVENT = "account_key_offer";

const DEC = new TextDecoder();

function offeredKey(plaintext: Uint8Array): AccountKey | null {
  try {
    const offer = JSON.parse(DEC.decode(plaintext)) as Record<string, unknown>;
    const { key_id: keyId, account_priv: priv, account_pub: pub } = offer;
    if (typeof keyId !== "string" || typeof priv !== "string" || typeof pub !== "string") {
      return null;
    }
    uuidBytes(keyId);
    const accountKey = accountKeyFromPrivate(keyId, b64uDecodeStrict(priv, KEY_LEN));
    return constantTimeEqual(accountKey.pub, b64uDecodeStrict(pub, KEY_LEN)) ? accountKey : null;
  } catch {
    return null;
  }
}

/**
 * Adopts the account key a pinned companion app offers over its pairing wrap,
 * which moves a CLI paired before account keys existed onto the account without
 * a new pairing. Only a pinned app may offer, only a CLI without a key accepts,
 * and the key must be the one the account publishes. Returns whether it adopted.
 */
export async function adoptOfferedAccountKey(args: {
  opened: OpenedEnvBroadcast;
  device: Device;
  call?: CortexCall;
}): Promise<boolean> {
  const call = args.call ?? cortexCall;
  if (args.opened.trust !== "peer" || args.opened.senderKind !== "app") return false;
  if (hasAccountKey()) return false;
  const accountKey = offeredKey(args.opened.plaintext);
  const userId = currentUserId();
  if (!accountKey || !userId) return false;
  const binding = {
    userId,
    keyId: accountKey.keyId,
    pub: accountKey.pub,
    signingPub: accountSigningPublicKey(accountKey),
  };
  const published = await fetchAccountKey(call);
  if (!published || published.key_id !== accountKey.keyId) return false;
  let publishedPub: Uint8Array;
  try {
    publishedPub = b64uDecodeStrict(published.public_key, KEY_LEN);
  } catch {
    return false;
  }
  if (!constantTimeEqual(publishedPub, accountKey.pub)) return false;
  if (
    !constantTimeEqual(b64uDecodeStrict(published.signing_public_key, KEY_LEN), binding.signingPub)
  )
    return false;
  saveBoundAccountKey(accountKey, binding);
  await ensureDeviceCertified(args.device, accountKey, call);
  return true;
}
