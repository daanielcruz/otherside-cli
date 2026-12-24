import {
  type AccessRequestProgress,
  beginAccessRequest,
  type PublishedAccountKey,
} from "@/backend/app/account-access.ts";
import { registerDeviceEnvironment } from "@/backend/app/peers.ts";
import {
  type AccountKey,
  accountSigningPublicKey,
  openAccountKeySealedToSecret,
  parseRecoveryCode,
} from "@/backend/shared/account-key.ts";
import {
  type CortexCall,
  cortexCall,
  fetchAccountKey,
  fetchRecoveryCopy,
} from "@/backend/shared/account-key-api.ts";
import { type AccountKeyBinding, saveBoundAccountKey } from "@/backend/shared/account-key-store.ts";
import { currentAuthScope, currentUserId } from "@/backend/shared/auth.ts";
import { ensureDeviceCertified } from "@/backend/shared/certified-devices.ts";
import type { Device } from "@/backend/shared/device.ts";
import { b64uDecodeStrict, constantTimeEqual, KEY_LEN, uuidBytes } from "@/backend/shared/e2ee.ts";

const UNCHECKED_KEY_MESSAGE = "the published account key did not check out";

/** The account key the broker publishes, or null when the account has none yet. */
export async function readPublishedAccountKey(
  call: CortexCall = cortexCall,
): Promise<PublishedAccountKey | null> {
  const row = await fetchAccountKey(call);
  if (!row) return null;
  try {
    uuidBytes(row.key_id);
    return {
      keyId: row.key_id,
      pub: b64uDecodeStrict(row.public_key, KEY_LEN),
      signingPub: b64uDecodeStrict(row.signing_public_key, KEY_LEN),
    };
  } catch {
    throw new Error(UNCHECKED_KEY_MESSAGE);
  }
}

/** The account signed in now; an admission binds it before its first broker call. */
function signedInUserId(): string {
  const userId = currentUserId();
  if (!userId) throw new Error("sign in before linking this CLI to the account");
  return userId;
}

/** The identity a key admitted for `userId` must still match when it is stored. */
export function bindingOf(userId: string, published: PublishedAccountKey): AccountKeyBinding {
  return { userId, keyId: published.keyId, pub: published.pub, signingPub: published.signingPub };
}

async function admitAccountKey(
  device: Device,
  accountKey: AccountKey,
  binding: AccountKeyBinding,
  call: CortexCall,
): Promise<void> {
  saveBoundAccountKey(accountKey, binding);
  // The next sync start certifies again, so a broker hiccup here costs nothing.
  await ensureDeviceCertified(device, accountKey, call).catch(() => {});
}

export interface AccountKeyApprovalHandle {
  result: Promise<void>;
  nudge(): void;
  cancel(): void;
}

/**
 * Asks the account's key-holding devices to admit this signed-in CLI. The key
 * arrives only after the user compares the six-digit code on both screens.
 */
export function requestAccountKeyApproval(args: {
  device?: Device;
  onProgress: (progress: AccessRequestProgress) => void;
  call?: CortexCall;
}): AccountKeyApprovalHandle {
  const call = args.call ?? cortexCall;
  let request: ReturnType<typeof beginAccessRequest> | null = null;
  let cancelled = false;
  const result = (async () => {
    const userId = signedInUserId();
    const published = await readPublishedAccountKey(call);
    if (!published) throw new Error("this account has no account key to approve");
    const device = args.device ?? (await registerDeviceEnvironment());
    if (cancelled) throw new Error("approval cancelled");
    request = beginAccessRequest({ device, published, call, onProgress: args.onProgress });
    await admitAccountKey(device, await request.result, bindingOf(userId, published), call);
  })();
  result.catch(() => {});
  return {
    result,
    nudge: () => request?.nudge(),
    cancel: () => {
      cancelled = true;
      request?.cancel();
    },
  };
}

/**
 * Restores the account key from the recovery code the user wrote down. The
 * opened key must be the one the account publishes, by id, encryption key and
 * signing key, or nothing is stored.
 */
export async function restoreAccountKeyWithRecoveryCode(args: {
  code: string;
  device?: Device;
  call?: CortexCall;
  /** Abandons the restore: once aborted, nothing is stored however far it got. */
  signal?: AbortSignal;
}): Promise<void> {
  if (currentAuthScope() !== "full") {
    throw new Error("the recovery code needs a full account sign-in");
  }
  const userId = signedInUserId();
  const call = args.call ?? cortexCall;
  const secret = parseRecoveryCode(args.code);
  const [published, copy] = await Promise.all([
    readPublishedAccountKey(call),
    fetchRecoveryCopy(call),
  ]);
  if (!published) throw new Error("this account has no account key to restore");
  let copyPub: Uint8Array;
  try {
    copyPub = b64uDecodeStrict(copy.public_key, KEY_LEN);
  } catch {
    throw new Error(UNCHECKED_KEY_MESSAGE);
  }
  if (copy.key_id !== published.keyId || !constantTimeEqual(copyPub, published.pub)) {
    throw new Error(UNCHECKED_KEY_MESSAGE);
  }
  let accountKey: AccountKey;
  try {
    accountKey = openAccountKeySealedToSecret({
      keyId: published.keyId,
      accountPub: published.pub,
      secret,
      purpose: "recovery",
      sealed: copy.recovery_seal,
    });
  } catch {
    throw new Error("that recovery code does not open this account's key");
  }
  if (!constantTimeEqual(accountSigningPublicKey(accountKey), published.signingPub)) {
    throw new Error(UNCHECKED_KEY_MESSAGE);
  }
  const device = args.device ?? (await registerDeviceEnvironment());
  if (args.signal?.aborted) throw new Error("restore cancelled");
  await admitAccountKey(device, accountKey, bindingOf(userId, published), call);
}
