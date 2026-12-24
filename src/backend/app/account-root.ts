import type { PublishedAccountKey } from "@/backend/app/account-access.ts";
import { readPublishedAccountKey } from "@/backend/app/account-admission.ts";
import { registerDeviceEnvironment } from "@/backend/app/peers.ts";
import {
  type AccountKey,
  type AccountKeyProofInput,
  type AccountKeyProofPurpose,
  accountSigningPublicKey,
  formatRecoveryCode,
  generateRecoverySecret,
  recoverySigningPublicKey,
  type SecretSeal,
  sealAccountKeyToSecret,
  signAccountKeyProof,
} from "@/backend/shared/account-key.ts";
import {
  type AccountKeyChallengeRow,
  type AccountKeyMaterialPayload,
  type AccountKeyRow,
  accountCortexCall,
  type CortexCall,
  confirmRecoveryCopy,
  createAccountKeyChallenge,
  createAccountKeyRoot,
  fetchRecoveryCopy,
  replaceAccountKeyRoot,
  replaceRecoveryCopy,
  resetAccountKeyRoot,
} from "@/backend/shared/account-key-api.ts";
import {
  type AccountKeyBinding,
  loadAccountKey,
  markRecoveryCodeConfirmed,
  saveBoundAccountKey,
} from "@/backend/shared/account-key-store.ts";
import {
  type AccountRootCandidate,
  clearAccountRootCandidate,
  loadAccountRootCandidate,
  loadOrCreateAccountRootCandidate,
  scrubPendingAccountRoots,
} from "@/backend/shared/account-root-candidate-store.ts";
import { withAccountTrustLock } from "@/backend/shared/account-trust-lock.ts";
import { currentAuthScope, currentUserId } from "@/backend/shared/auth.ts";
import { ensureDeviceCertified } from "@/backend/shared/certified-devices.ts";
import { type Device, ensureDevice } from "@/backend/shared/device.ts";
import {
  type Bytes,
  b64uDecodeStrict,
  b64uEncode,
  constantTimeEqual,
  KEY_LEN,
} from "@/backend/shared/e2ee.ts";

// Every root this CLI proposes is kept, private key only, before the broker sees
// it, so a change whose answer was lost is adopted rather than left with no device
// holding the key. A recovery secret is never written anywhere: its code exists in
// memory until it is shown, and a key whose code was lost is stored flagged so the
// account panel offers a new code. Each attempt asks for a fresh challenge under
// fresh idempotency keys; a spent challenge is never replayed.

export const ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT = "ERASE_UNREADABLE_DATA" as const;

export interface AccountRootChangeResult {
  accountKey: AccountKey;
  recoveryCode: string;
  /** Null when a restart recovered a committed response whose count was unavailable. */
  devicesRevoked: number | null;
}

export interface RecoveryCodeChangeResult {
  recoveryCode: string;
}

/**
 * `created`: this CLI now holds the account's first key, and `recoveryCode` is
 * the one copy of its code. `taken`: another device created the key first, so
 * nothing was stored and this CLI links by approval or the recovery code.
 */
export type FirstAccountRootResult =
  | { outcome: "created"; recoveryCode: string }
  | { outcome: "taken" };

/** A recovery secret and the account key sealed under it; only ever held in memory. */
interface RecoveryCopy {
  recoverySecret: Bytes;
  recoverySeal: SecretSeal;
}

/** The account an operation was started for, and broker calls bound to it. */
interface FullAccountContext {
  device: Device;
  userId: string;
  call: CortexCall;
}

interface AccountKeyContext extends FullAccountContext {
  accountKey: AccountKey;
}

function fullAccountContext(call?: CortexCall): FullAccountContext {
  scrubPendingAccountRoots();
  if (currentAuthScope() !== "full") {
    throw new Error("account-root changes require a full account sign-in");
  }
  const userId = currentUserId();
  if (!userId) throw new Error("account-root changes require a signed-in account");
  return { device: ensureDevice(), userId, call: call ?? accountCortexCall(userId) };
}

function currentAccountContext(call?: CortexCall): AccountKeyContext {
  const current = fullAccountContext(call);
  const accountKey = loadAccountKey();
  if (!accountKey) throw new Error("this operation requires the current account key");
  return { ...current, accountKey };
}

function challengeInput(
  row: AccountKeyChallengeRow,
  expected: { keyId: string; purpose: AccountKeyProofPurpose },
  userId: string,
): AccountKeyProofInput {
  if (row.key_id !== expected.keyId || row.purpose !== expected.purpose) {
    throw new Error("the account-key challenge did not match the requested operation");
  }
  const expiresAt = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new Error("the account-key challenge expired");
  }
  return {
    challengeId: row.challenge_id,
    userId,
    keyId: expected.keyId,
    purpose: expected.purpose,
    challenge: b64uDecodeStrict(row.challenge, KEY_LEN),
  };
}

/** A fresh, single-use challenge for this attempt alone. */
async function freshChallenge(
  ctx: FullAccountContext,
  keyId: string,
  purpose: AccountKeyProofPurpose,
): Promise<AccountKeyProofInput> {
  const row = await createAccountKeyChallenge(
    { keyId, purpose, idempotencyKey: crypto.randomUUID() },
    ctx.call,
  );
  return challengeInput(row, { keyId, purpose }, ctx.userId);
}

function newRecoveryCopy(accountKey: AccountKey): RecoveryCopy {
  const recoverySecret = generateRecoverySecret();
  return {
    recoverySecret,
    recoverySeal: sealAccountKeyToSecret({
      accountKey,
      secret: recoverySecret,
      purpose: "recovery",
    }),
  };
}

function materialOf(accountKey: AccountKey, copy: RecoveryCopy): AccountKeyMaterialPayload {
  return {
    keyId: accountKey.keyId,
    publicKey: b64uEncode(accountKey.pub),
    signingPublicKey: b64uEncode(accountSigningPublicKey(accountKey)),
    recoverySeal: copy.recoverySeal,
    recoveryPublicKey: b64uEncode(recoverySigningPublicKey(copy.recoverySecret)),
  };
}

function isPublishedRoot(published: PublishedAccountKey, candidate: AccountKey): boolean {
  return (
    published.keyId === candidate.keyId &&
    constantTimeEqual(published.pub, candidate.pub) &&
    constantTimeEqual(published.signingPub, accountSigningPublicKey(candidate))
  );
}

function assertPublishedRow(row: AccountKeyRow, candidate: AccountKey): void {
  try {
    const published = {
      keyId: row.key_id,
      pub: b64uDecodeStrict(row.public_key, KEY_LEN),
      signingPub: b64uDecodeStrict(row.signing_public_key, KEY_LEN),
    };
    if (isPublishedRoot(published, candidate)) return;
  } catch {}
  throw new Error("the broker returned a different account root");
}

function revokedCount(row: { devices_revoked: number }): number {
  if (!Number.isSafeInteger(row.devices_revoked) || row.devices_revoked < 0) {
    throw new Error("the broker returned an invalid revoked-device count");
  }
  return row.devices_revoked;
}

/** Publishes `copy` as the recovery copy of the held key under its own authority. */
async function publishRecoveryCopy(ctx: AccountKeyContext, copy: RecoveryCopy): Promise<void> {
  const challenge = await freshChallenge(ctx, ctx.accountKey.keyId, "replace_recovery");
  const row = await replaceRecoveryCopy(
    {
      keyId: ctx.accountKey.keyId,
      currentDeviceId: ctx.device.id,
      recoverySeal: copy.recoverySeal,
      recoveryPublicKey: b64uEncode(recoverySigningPublicKey(copy.recoverySecret)),
      proof: {
        type: "account_key",
        challengeId: challenge.challengeId,
        signature: signAccountKeyProof(ctx.accountKey, challenge),
      },
      idempotencyKey: crypto.randomUUID(),
    },
    ctx.call,
  );
  if (row.key_id !== ctx.accountKey.keyId || !Number.isFinite(Date.parse(row.updated_at))) {
    throw new Error("the broker returned an invalid recovery replacement");
  }
}

/** A new recovery code for the held key, published before it is returned. */
async function issueCode(ctx: AccountKeyContext): Promise<string> {
  const copy = newRecoveryCopy(ctx.accountKey);
  await publishRecoveryCopy(ctx, copy);
  return formatRecoveryCode(copy.recoverySecret);
}

/**
 * Gives the held account key a new recovery code and returns it. The code lives
 * only in this result: the code it replaces stops working.
 */
export async function issueRecoveryCode(call?: CortexCall): Promise<RecoveryCodeChangeResult> {
  return { recoveryCode: await issueCode(currentAccountContext(call)) };
}

/** Confirms that the current recovery code was saved, using account-key authority. */
export async function confirmCurrentRecoveryCode(call?: CortexCall): Promise<void> {
  const ctx = currentAccountContext(call);
  const published = await fetchRecoveryCopy(ctx.call);
  if (
    published.key_id !== ctx.accountKey.keyId ||
    !constantTimeEqual(b64uDecodeStrict(published.public_key, KEY_LEN), ctx.accountKey.pub)
  ) {
    throw new Error("the broker returned a different account root");
  }
  if (!published.recovery_confirmed) {
    const challenge = await freshChallenge(ctx, ctx.accountKey.keyId, "confirm_recovery");
    const row = await confirmRecoveryCopy(
      {
        keyId: ctx.accountKey.keyId,
        currentDeviceId: ctx.device.id,
        proof: {
          type: "account_key",
          challengeId: challenge.challengeId,
          signature: signAccountKeyProof(ctx.accountKey, challenge),
        },
        idempotencyKey: crypto.randomUUID(),
      },
      ctx.call,
    );
    if (row.key_id !== ctx.accountKey.keyId || !Number.isFinite(Date.parse(row.confirmed_at))) {
      throw new Error("the broker returned an invalid recovery confirmation");
    }
  }
  markRecoveryCodeConfirmed(ctx.accountKey.keyId);
}

/**
 * Stores a proposed root the broker publishes as `ctx.userId`'s account key,
 * flagged until its recovery code is confirmed, and forgets the proposal in the
 * same locked step; a sign-in that changed meanwhile stores nothing.
 */
async function storePublishedCandidate(
  ctx: FullAccountContext,
  candidate: AccountRootCandidate,
): Promise<void> {
  const { accountKey } = candidate;
  const binding: AccountKeyBinding = {
    userId: ctx.userId,
    keyId: accountKey.keyId,
    pub: accountKey.pub,
    signingPub: accountSigningPublicKey(accountKey),
  };
  withAccountTrustLock(() => {
    saveBoundAccountKey(accountKey, binding, { recoveryUnconfirmed: true });
    clearAccountRootCandidate(ctx.userId, accountKey.keyId);
  });
  // The next sync start certifies again, so a broker hiccup here costs nothing.
  await ensureDeviceCertified(ctx.device, accountKey, ctx.call).catch(() => {});
}

/**
 * Stores the published candidate and returns its recovery code: the one sealed
 * in `copy`, or a new one when the copy the broker kept is not known here.
 */
async function adoptCandidate(
  ctx: FullAccountContext,
  candidate: AccountRootCandidate,
  copy: RecoveryCopy | null,
): Promise<string> {
  await storePublishedCandidate(ctx, candidate);
  if (copy) return formatRecoveryCode(copy.recoverySecret);
  return issueCode({ ...ctx, accountKey: candidate.accountKey });
}

/** The key the broker publishes after `failure`, or `failure` itself when it cannot say. */
async function publishedAfter(failure: unknown, call: CortexCall): Promise<PublishedAccountKey> {
  let published: PublishedAccountKey | null;
  try {
    published = await readPublishedAccountKey(call);
  } catch {
    throw failure;
  }
  if (!published) throw failure;
  return published;
}

/**
 * Creates the account's first key on this CLI while the account has none. The
 * broker creates a first key only while none exists, so when another device won
 * the race this CLI stores nothing.
 */
export async function createFirstAccountRoot(
  args: { device?: Device; call?: CortexCall } = {},
): Promise<FirstAccountRootResult> {
  const account = fullAccountContext(args.call);
  const candidate = loadOrCreateAccountRootCandidate("create", null, account.userId);
  const { accountKey } = candidate;
  const taken = (): FirstAccountRootResult => {
    clearAccountRootCandidate(account.userId, accountKey.keyId);
    return { outcome: "taken" };
  };
  const created = (recoveryCode: string): FirstAccountRootResult => ({
    outcome: "created",
    recoveryCode,
  });
  const published = await readPublishedAccountKey(account.call);
  if (published && published.keyId !== accountKey.keyId) return taken();
  const ctx = { ...account, device: args.device ?? (await registerDeviceEnvironment()) };
  if (published) {
    if (!isPublishedRoot(published, accountKey)) {
      throw new Error("the broker returned a different account root");
    }
    return created(await adoptCandidate(ctx, candidate, null));
  }
  const copy = newRecoveryCopy(accountKey);
  try {
    const challenge = await freshChallenge(ctx, accountKey.keyId, "create");
    const row = await createAccountKeyRoot(
      {
        ...materialOf(accountKey, copy),
        currentDeviceId: ctx.device.id,
        proof: {
          challengeId: challenge.challengeId,
          signature: signAccountKeyProof(accountKey, challenge),
        },
        idempotencyKey: crypto.randomUUID(),
      },
      ctx.call,
    );
    assertPublishedRow(row, accountKey);
  } catch (err) {
    // A refused or unanswered creation may still have been ours; the published key decides.
    const after = await publishedAfter(err, ctx.call);
    if (after.keyId !== accountKey.keyId) return taken();
    if (!isPublishedRoot(after, accountKey)) throw err;
    // Which attempt's recovery copy the broker kept is unknown, so the code is issued anew.
    return created(await adoptCandidate(ctx, candidate, null));
  }
  return created(await adoptCandidate(ctx, candidate, copy));
}

/** Replaces the root with proof from both the current and proposed account keys. */
export async function replaceCurrentAccountRoot(
  call?: CortexCall,
): Promise<AccountRootChangeResult> {
  const ctx = currentAccountContext(call);
  const candidate = loadOrCreateAccountRootCandidate(
    "replace_root",
    ctx.accountKey.keyId,
    ctx.userId,
  );
  const published = await readPublishedAccountKey(ctx.call);
  if (published && isPublishedRoot(published, candidate.accountKey)) {
    return finishRootChange(ctx, candidate, null, null);
  }
  const copy = newRecoveryCopy(candidate.accountKey);
  const challenge = await freshChallenge(ctx, candidate.accountKey.keyId, "replace_root");
  const row = await replaceAccountKeyRoot(
    {
      ...materialOf(candidate.accountKey, copy),
      currentDeviceId: ctx.device.id,
      authorityProof: {
        type: "account_key",
        challengeId: challenge.challengeId,
        signature: signAccountKeyProof(ctx.accountKey, challenge),
      },
      possessionSignature: signAccountKeyProof(candidate.accountKey, challenge),
      idempotencyKey: crypto.randomUUID(),
    },
    ctx.call,
  );
  assertPublishedRow(row, candidate.accountKey);
  return finishRootChange(ctx, candidate, copy, revokedCount(row));
}

/** Resets an inaccessible root only after the caller supplies the exact data-loss acknowledgement. */
export async function resetCurrentAccountRoot(
  acknowledgement: typeof ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT,
  call?: CortexCall,
): Promise<AccountRootChangeResult> {
  if (acknowledgement !== ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT) {
    throw new Error("account-root reset requires the explicit data-loss acknowledgement");
  }
  const ctx = fullAccountContext(call);
  const published = await readPublishedAccountKey(ctx.call);
  if (!published) throw new Error("account-root reset requires an existing account root");
  const pending = loadAccountRootCandidate(ctx.userId);
  if (pending?.purpose === "reset" && isPublishedRoot(published, pending.accountKey)) {
    return finishRootChange(ctx, pending, null, null);
  }
  const candidate = loadOrCreateAccountRootCandidate("reset", published.keyId, ctx.userId);
  const copy = newRecoveryCopy(candidate.accountKey);
  const challenge = await freshChallenge(ctx, candidate.accountKey.keyId, "reset");
  const row = await resetAccountKeyRoot(
    {
      ...materialOf(candidate.accountKey, copy),
      currentDeviceId: ctx.device.id,
      proof: {
        challengeId: challenge.challengeId,
        signature: signAccountKeyProof(candidate.accountKey, challenge),
      },
      acknowledgeDataLoss: acknowledgement,
      idempotencyKey: crypto.randomUUID(),
    },
    ctx.call,
  );
  assertPublishedRow(row, candidate.accountKey);
  return finishRootChange(ctx, candidate, copy, revokedCount(row));
}

async function finishRootChange(
  ctx: FullAccountContext,
  candidate: AccountRootCandidate,
  copy: RecoveryCopy | null,
  devicesRevoked: number | null,
): Promise<AccountRootChangeResult> {
  const recoveryCode = await adoptCandidate(ctx, candidate, copy);
  return { accountKey: candidate.accountKey, recoveryCode, devicesRevoked };
}

/** What the broker publishes for one account, and whether its pending root was just stored. */
export interface AccountRootSettlement {
  published: PublishedAccountKey | null;
  stored: boolean;
}

/**
 * Reads the key the broker publishes for `userId`, with that account's credential
 * only, and settles a root `userId` proposed but never heard back about: stores it
 * when it is that key, flagged so a new recovery code is offered, and forgets it
 * only when that account publishes a key with another id. A change that has not
 * landed yet, an answer that contradicts itself, or a sign-in that moved to
 * another account leaves it alone.
 */
export async function settleAccountRoot(
  userId: string,
  args: { device?: Device; call?: CortexCall } = {},
): Promise<AccountRootSettlement> {
  const call = args.call ?? accountCortexCall(userId);
  const published = await readPublishedAccountKey(call);
  const candidate = loadAccountRootCandidate(userId);
  if (!candidate || !published) return { published, stored: false };
  if (isPublishedRoot(published, candidate.accountKey)) {
    const device = args.device ?? (await registerDeviceEnvironment());
    await storePublishedCandidate({ userId, call, device }, candidate);
    return { published, stored: true };
  }
  const notLandedYet = published.keyId === candidate.sourceKeyId;
  if (published.keyId !== candidate.accountKey.keyId && !notLandedYet) {
    clearAccountRootCandidate(userId, candidate.accountKey.keyId);
  }
  return { published, stored: false };
}
