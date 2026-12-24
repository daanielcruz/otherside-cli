import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AccountKey,
  type AccountKeyProofPurpose,
  accountKeyFromPrivate,
} from "@/backend/shared/account-key.ts";
import { withAccountTrustLock } from "@/backend/shared/account-trust-lock.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import {
  b64uDecodeStrict,
  b64uEncode,
  KEY_LEN,
  randomBytes,
  uuidBytes,
} from "@/backend/shared/e2ee.ts";
import { ensureRemoteHome, remoteHome } from "@/backend/shared/paths.ts";
import { atomicWriteFileSync } from "@/kernel/std/fs/secure-fs.ts";

const FILE_MODE = 0o600;
const STORE_PATH = "account_root_pending.json";

/** What a proposed root becomes: the account's first key, a replacement, or a reset. */
export type AccountRootPurpose = Extract<
  AccountKeyProofPurpose,
  "create" | "replace_root" | "reset"
>;

/**
 * An account key this CLI proposed and may already have published. It is kept so
 * a change whose answer was lost is adopted rather than left with no device
 * holding the key. It never carries a recovery secret: a recovery code exists
 * only in memory, and one that was lost is replaced, never restored.
 */
export interface AccountRootCandidate {
  purpose: AccountRootPurpose;
  /** The root it replaces; null for the first key. */
  sourceKeyId: string | null;
  accountKey: AccountKey;
}

interface StoredRootCandidate {
  purpose: AccountRootPurpose;
  source_key_id: string | null;
  key_id: string;
  account_priv_b64: string;
}

interface PendingAccountRootFile {
  version: 1;
  users: Record<string, { root?: StoredRootCandidate }>;
}

function candidatePath(): string {
  return join(remoteHome(), STORE_PATH);
}

function parseFile(text: string): PendingAccountRootFile {
  try {
    const parsed = JSON.parse(text) as Partial<PendingAccountRootFile> | null;
    if (parsed?.version === 1 && typeof parsed.users === "object" && parsed.users !== null) {
      return { version: 1, users: parsed.users };
    }
  } catch {}
  return { version: 1, users: {} };
}

/** Only the proposed keys of `file`: every other field is dropped. */
function allowedFile(file: PendingAccountRootFile): PendingAccountRootFile {
  const users: PendingAccountRootFile["users"] = {};
  for (const [userId, state] of Object.entries(file.users)) {
    const candidate = candidateOf(state?.root);
    if (candidate) users[userId] = { root: storedOf(candidate) };
  }
  return { version: 1, users };
}

function serialized(file: PendingAccountRootFile): string {
  return JSON.stringify(allowedFile(file), null, 2);
}

/**
 * The pending file, rewritten first under the lock when it holds anything but
 * proposed keys, so a field an older build kept (a recovery secret) never
 * outlives the read that finds it.
 */
function readFile(): PendingAccountRootFile {
  const path = candidatePath();
  if (!existsSync(path)) return { version: 1, users: {} };
  const text = readFileSync(path, "utf8");
  const file = parseFile(text);
  if (text === serialized(file)) return file;
  return withAccountTrustLock(() => {
    if (!existsSync(path)) return { version: 1, users: {} };
    const current = parseFile(readFileSync(path, "utf8"));
    writeFile(current);
    return allowedFile(current);
  });
}

/** Writes only the proposed keys, so a field an older build kept never survives a write. */
function writeFile(file: PendingAccountRootFile): void {
  ensureRemoteHome();
  atomicWriteFileSync(candidatePath(), serialized(file), FILE_MODE);
}

/** Rewrites a pending file an older build left with anything but proposed keys. */
export function scrubPendingAccountRoots(): void {
  readFile();
}

function validUuid(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    uuidBytes(value);
    return true;
  } catch {
    return false;
  }
}

function isPurpose(value: unknown): value is AccountRootPurpose {
  return value === "create" || value === "replace_root" || value === "reset";
}

function candidateOf(
  stored: Partial<StoredRootCandidate> | undefined,
): AccountRootCandidate | null {
  if (!stored || !isPurpose(stored.purpose) || !validUuid(stored.key_id)) return null;
  const sourceKeyId = stored.purpose === "create" ? null : stored.source_key_id;
  if (sourceKeyId !== null && !validUuid(sourceKeyId)) return null;
  if (typeof stored.account_priv_b64 !== "string") return null;
  try {
    return {
      purpose: stored.purpose,
      sourceKeyId,
      accountKey: accountKeyFromPrivate(
        stored.key_id,
        b64uDecodeStrict(stored.account_priv_b64, KEY_LEN),
      ),
    };
  } catch {
    return null;
  }
}

function storedOf(candidate: AccountRootCandidate): StoredRootCandidate {
  return {
    purpose: candidate.purpose,
    source_key_id: candidate.sourceKeyId,
    key_id: candidate.accountKey.keyId,
    account_priv_b64: b64uEncode(candidate.accountKey.priv),
  };
}

/**
 * Changes `userId`'s proposed root under the lock, only while `userId` is still
 * the account signed in, so an answer meant for one account never touches another's.
 */
function updateCandidate<T>(
  userId: string,
  update: (current: AccountRootCandidate | null) => {
    next: AccountRootCandidate | null;
    result: T;
  },
): T {
  return withAccountTrustLock(() => {
    if (currentUserId() !== userId) {
      throw new Error("the signed-in account changed; nothing was stored");
    }
    const file = readFile();
    const { next, result } = update(candidateOf(file.users[userId]?.root));
    if (next) file.users[userId] = { root: storedOf(next) };
    else delete file.users[userId];
    writeFile(file);
    return result;
  });
}

function signedInUserId(): string {
  const userId = currentUserId();
  if (!userId) throw new Error("account-root operation needs a signed-in account");
  return userId;
}

/**
 * The root `userId` proposes for `purpose`, kept before the broker sees it so
 * every retry proposes the same key. Another pending change refuses this one.
 */
export function loadOrCreateAccountRootCandidate(
  purpose: AccountRootPurpose,
  sourceKeyId: string | null,
  userId: string = signedInUserId(),
): AccountRootCandidate {
  return updateCandidate(userId, (existing) => {
    if (existing) {
      if (existing.purpose !== purpose || existing.sourceKeyId !== sourceKeyId) {
        throw new Error("another account-root change is still pending");
      }
      return { next: existing, result: existing };
    }
    const candidate: AccountRootCandidate = {
      purpose,
      sourceKeyId,
      accountKey: accountKeyFromPrivate(crypto.randomUUID(), randomBytes(KEY_LEN)),
    };
    return { next: candidate, result: candidate };
  });
}

/** The root `userId` proposed and has not settled, if any. */
export function loadAccountRootCandidate(userId: string): AccountRootCandidate | null {
  return candidateOf(readFile().users[userId]?.root);
}

export function hasAccountRootCandidate(userId: string): boolean {
  return loadAccountRootCandidate(userId) !== null;
}

/** Forgets `userId`'s proposed root `keyId`, once stored as the account key or lost to another. */
export function clearAccountRootCandidate(userId: string, keyId: string): void {
  updateCandidate(userId, (existing) => ({
    next: existing?.accountKey.keyId === keyId ? null : existing,
    result: undefined,
  }));
}

export function clearCurrentAccountRootCandidates(userId = currentUserId()): void {
  if (!userId || !existsSync(candidatePath())) return;
  withAccountTrustLock(() => {
    const file = readFile();
    delete file.users[userId];
    writeFile(file);
  });
}

export function clearAllAccountRootCandidates(): void {
  if (!existsSync(candidatePath())) return;
  withAccountTrustLock(() => writeFile({ version: 1, users: {} }));
}
