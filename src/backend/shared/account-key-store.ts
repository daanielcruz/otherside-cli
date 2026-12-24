import { existsSync, readFileSync } from "node:fs";
import {
  type AccountKey,
  accountKeyFromPrivate,
  accountSigningPublicKey,
} from "@/backend/shared/account-key.ts";
import { withAccountTrustLock } from "@/backend/shared/account-trust-lock.ts";
import { currentUserEmail, currentUserId } from "@/backend/shared/auth.ts";
import {
  type Bytes,
  b64uDecodeStrict,
  b64uEncode,
  constantTimeEqual,
  KEY_LEN,
  uuidBytes,
} from "@/backend/shared/e2ee.ts";
import { accountKeyPath, ensureRemoteHome } from "@/backend/shared/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";

const FILE_MODE = 0o600;

interface StoredAccountKey {
  key_id: string;
  priv_b64: string;
  pub_b64: string;
  obtained_at: string;
  user_email?: string | undefined;
  /** This CLI created the key and the user has not yet confirmed saving its recovery code. */
  recovery_unconfirmed?: true | undefined;
}

export type AccountTrustRevocationReason = "unpaired" | "account_reset" | "root_replaced";

export interface AccountTrustRevocationNotice {
  reason: AccountTrustRevocationReason;
  recordedAt: string;
}

interface StoredAccountTrustRevocationNotice {
  reason: AccountTrustRevocationReason;
  recorded_at: string;
}

interface AccountKeyFile {
  version: 1;
  keys: Record<string, StoredAccountKey>;
  revocations: Record<string, StoredAccountTrustRevocationNotice>;
}

function readFile(): AccountKeyFile {
  const path = accountKeyPath();
  if (!existsSync(path)) return { version: 1, keys: {}, revocations: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<AccountKeyFile> | null;
    if (parsed?.version === 1 && typeof parsed.keys === "object" && parsed.keys !== null) {
      return {
        version: 1,
        keys: parsed.keys,
        revocations:
          typeof parsed.revocations === "object" && parsed.revocations !== null
            ? parsed.revocations
            : {},
      };
    }
  } catch {}
  return { version: 1, keys: {}, revocations: {} };
}

function writeFile(file: AccountKeyFile): void {
  ensureRemoteHome();
  atomicWriteFileSync(accountKeyPath(), JSON.stringify(file, null, 2), FILE_MODE);
}

/**
 * Reads, changes and replaces the file for the account signed in when the lock
 * is taken; a process that read before a revocation cannot write after it.
 */
function updateSignedInAccount(update: (file: AccountKeyFile, userId: string) => boolean): void {
  withAccountTrustLock(() => {
    const userId = currentUserId();
    if (!userId) throw new Error("account key needs a signed-in account");
    const file = readFile();
    if (update(file, userId)) writeFile(file);
  });
}

/** A stored record counts only when its private key still derives its public key. */
function fromStored(stored: StoredAccountKey): AccountKey | null {
  try {
    uuidBytes(stored.key_id);
    const accountKey = accountKeyFromPrivate(
      stored.key_id,
      b64uDecodeStrict(stored.priv_b64, KEY_LEN),
    );
    const pub = b64uDecodeStrict(stored.pub_b64, KEY_LEN);
    return constantTimeEqual(accountKey.pub, pub) ? accountKey : null;
  } catch {
    return null;
  }
}

/** The account key this CLI holds for the signed-in account, if it has been admitted. */
export function loadAccountKey(): AccountKey | null {
  const userId = currentUserId();
  if (!userId) return null;
  const stored = readFile().keys[userId];
  return stored ? fromStored(stored) : null;
}

export function hasAccountKey(): boolean {
  return loadAccountKey() !== null;
}

export function accountKeyOwners(): Array<{ userId: string; email: string | undefined }> {
  return Object.entries(readFile().keys)
    .filter(([, key]) => fromStored(key) !== null)
    .map(([userId, key]) => ({ userId, email: key.user_email }));
}

export function clearAllAccountKeys(): void {
  withAccountTrustLock(() => {
    const file = readFile();
    file.keys = {};
    writeFile(file);
  });
}

export interface SavedAccountKeyOptions {
  /** The key was created here and its recovery code is not confirmed as saved yet. */
  recoveryUnconfirmed?: boolean;
}

export function saveAccountKey(accountKey: AccountKey, options: SavedAccountKeyOptions = {}): void {
  updateSignedInAccount((file, userId) => {
    file.keys[userId] = {
      key_id: accountKey.keyId,
      priv_b64: b64uEncode(accountKey.priv),
      pub_b64: b64uEncode(accountKey.pub),
      obtained_at: new Date().toISOString(),
      user_email: currentUserEmail() ?? undefined,
      ...(options.recoveryUnconfirmed ? { recovery_unconfirmed: true as const } : {}),
    };
    delete file.revocations[userId];
    return true;
  });
}

/** The account and key an admission verified before it asked the broker for anything. */
export interface AccountKeyBinding {
  userId: string;
  keyId: string;
  pub: Bytes;
  signingPub: Bytes;
}

function matchesBinding(accountKey: AccountKey, binding: AccountKeyBinding): boolean {
  return (
    accountKey.keyId === binding.keyId &&
    constantTimeEqual(accountKey.pub, binding.pub) &&
    constantTimeEqual(accountSigningPublicKey(accountKey), binding.signingPub)
  );
}

/**
 * Stores a key admitted over the network only if, under the lock, the account
 * signed in is still the one bound before the request and the key is the one it
 * publishes. A sign-in that changed meanwhile stores nothing.
 */
export function saveBoundAccountKey(
  accountKey: AccountKey,
  binding: AccountKeyBinding,
  options: SavedAccountKeyOptions = {},
): void {
  withAccountTrustLock(() => {
    if (currentUserId() !== binding.userId) {
      throw new Error("the signed-in account changed before the key arrived; nothing was stored");
    }
    if (!matchesBinding(accountKey, binding)) {
      throw new Error("the admitted key is not the account's published key; nothing was stored");
    }
    saveAccountKey(accountKey, options);
  });
}

/** Whether the held key was created here and its recovery code was never confirmed as saved. */
export function hasUnconfirmedRecoveryCode(): boolean {
  const userId = currentUserId();
  if (!userId) return false;
  const stored = readFile().keys[userId];
  return stored?.recovery_unconfirmed === true && fromStored(stored) !== null;
}

/** Records that the user saved the recovery code of the held key `keyId`. */
export function markRecoveryCodeConfirmed(keyId: string): void {
  updateSignedInAccount((file, userId) => {
    const stored = file.keys[userId];
    if (stored?.key_id !== keyId || stored.recovery_unconfirmed !== true) return false;
    delete stored.recovery_unconfirmed;
    return true;
  });
}

/** Forgets the signed-in account's key; other accounts' keys on this machine stay. */
export function clearAccountKey(userId = currentUserId()): void {
  if (!userId) return;
  withAccountTrustLock(() => {
    const file = readFile();
    if (!(userId in file.keys)) return;
    delete file.keys[userId];
    writeFile(file);
  });
}

function isRevocationReason(value: unknown): value is AccountTrustRevocationReason {
  return value === "unpaired" || value === "account_reset" || value === "root_replaced";
}

function revocationNoticeOf(value: unknown): AccountTrustRevocationNotice | null {
  const stored = value as Partial<StoredAccountTrustRevocationNotice> | null;
  if (!isRevocationReason(stored?.reason) || typeof stored.recorded_at !== "string") return null;
  return { reason: stored.reason, recordedAt: stored.recorded_at };
}

/** Erases this account's private key and leaves a durable explanation for the user. */
export function recordAccountTrustRevocation(
  reason: AccountTrustRevocationReason,
  userId = currentUserId(),
): void {
  if (!userId) return;
  withAccountTrustLock(() => {
    const file = readFile();
    delete file.keys[userId];
    file.revocations[userId] = { reason, recorded_at: new Date().toISOString() };
    writeFile(file);
  });
}

/** The current account's notice, or the newest one when its revoked credential was cleared. */
export function loadAccountTrustRevocationNotice(): AccountTrustRevocationNotice | null {
  const file = readFile();
  const userId = currentUserId();
  if (userId) return revocationNoticeOf(file.revocations[userId]);
  let newest: AccountTrustRevocationNotice | null = null;
  for (const stored of Object.values(file.revocations)) {
    const notice = revocationNoticeOf(stored);
    if (notice && (!newest || notice.recordedAt > newest.recordedAt)) newest = notice;
  }
  return newest;
}
