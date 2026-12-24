import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { DeviceKind } from "@/backend/shared/device-kind.ts";
import {
  assertLen,
  type Bytes,
  b64uDecodeStrict,
  b64uEncode,
  concat,
  constantTimeEqual,
  KEY_LEN,
  NONCE_LEN,
  randomBytes,
  uuidBytes,
  x25519SharedSecret,
} from "@/backend/shared/e2ee.ts";

// The account key is one X25519 keypair per account, held by every trusted
// device. These are the ways it travels between devices without the broker
// being able to open it, plus the proofs that tie a device key to the account:
// an Ed25519 key derived from the account key signs each device's key, and the
// broker holds that signing key's public half so it can check them too.

/** The account's keypair and the id that names it on the wire. */
export interface AccountKey {
  keyId: string;
  priv: Bytes;
  pub: Bytes;
}

/** The account key sealed to one device's X25519 key. */
export type DeviceSeal = { v: 1; e: string; n: string; ct: string };

/** The account key sealed to a secret the user or a link carries. */
export type SecretSeal = { v: 1; n: string; ct: string };

/**
 * The one failure every seal opening reports, whatever went wrong — a version,
 * a length, the tag or the recovered key — so a failed open reveals nothing.
 */
export class AccountKeySealError extends Error {
  constructor() {
    super("account key seal could not be opened");
    this.name = "AccountKeySealError";
  }
}

const ENC = new TextEncoder();

const INFO_DEVICE_SEAL = ENC.encode("otherside/account-key-seal/v1");
const INFO_ACCOUNT_SIGNING = ENC.encode("otherside/account-sign/v1");
const ACCESS_COMMIT_LABEL = ENC.encode("otherside/access-commit/v2");
const ACCESS_MATCH_LABEL = ENC.encode("otherside/access-match/v1");
const ACCOUNT_KEY_PROOF_LABEL = ENC.encode("otherside/account-key-proof/v1");
const RECOVERY_SIGNING_INFO = ENC.encode("otherside/recovery-sign/v1");

export const ACCOUNT_KEY_PROOF_PURPOSES = [
  "create",
  "replace_root",
  "replace_recovery",
  "confirm_recovery",
  "reset",
] as const;
export type AccountKeyProofPurpose = (typeof ACCOUNT_KEY_PROOF_PURPOSES)[number];

const AEAD_TAG_LEN = 16;
const CERTIFICATE_LEN = 64;
const SEALED_KEY_LEN = KEY_LEN + AEAD_TAG_LEN;
const RECOVERY_SECRET_LEN = 15;
const MATCH_CODE_MODULUS = 1_000_000;
const MATCH_CODE_DIGITS = 6;

/**
 * Each secret a seal can be opened with: the recovery code the user keeps, or
 * the single-use secret a local link carries to a browser on the same machine.
 */
const SECRET_SEAL_PURPOSES = {
  recovery: {
    info: ENC.encode("otherside/account-key-recovery/v1"),
    secretLength: RECOVERY_SECRET_LEN,
  },
  handoff: { info: ENC.encode("otherside/account-key-handoff/v1"), secretLength: KEY_LEN },
} as const;

export type SecretSealPurpose = keyof typeof SECRET_SEAL_PURPOSES;

export function accountKeyFromPrivate(keyId: string, priv: Bytes): AccountKey {
  assertLen("account priv", priv, KEY_LEN);
  return { keyId, priv, pub: x25519.getPublicKey(priv) };
}

function deviceSealAd(args: {
  keyId: string;
  recipientDeviceId: string;
  accountPub: Bytes;
  ephemeralPub: Bytes;
}): Bytes {
  return concat(
    uuidBytes(args.keyId),
    uuidBytes(args.recipientDeviceId),
    args.accountPub,
    args.ephemeralPub,
  );
}

/**
 * Seals the account key to a device's X25519 key. The salt binds the seal to a
 * secret the broker never sees — a link secret, or the approval transcript hash.
 */
export function sealAccountKeyToDevice(args: {
  accountKey: AccountKey;
  recipientDeviceId: string;
  recipientPub: Bytes;
  salt: Bytes;
  ephemeralPriv?: Bytes;
  nonce?: Bytes;
}): DeviceSeal {
  assertLen("recipientPub", args.recipientPub, KEY_LEN);
  assertLen("salt", args.salt, KEY_LEN);
  const ephemeralPriv = args.ephemeralPriv ?? randomBytes(KEY_LEN);
  assertLen("ephemeralPriv", ephemeralPriv, KEY_LEN);
  const ephemeralPub = x25519.getPublicKey(ephemeralPriv);
  const shared = x25519SharedSecret(ephemeralPriv, args.recipientPub);
  const sealKey = hkdf(sha256, shared, args.salt, INFO_DEVICE_SEAL, KEY_LEN);
  const nonce = args.nonce ?? randomBytes(NONCE_LEN);
  assertLen("nonce", nonce, NONCE_LEN);
  const ad = deviceSealAd({
    keyId: args.accountKey.keyId,
    recipientDeviceId: args.recipientDeviceId,
    accountPub: args.accountKey.pub,
    ephemeralPub,
  });
  const ct = xchacha20poly1305(sealKey, nonce, ad).encrypt(args.accountKey.priv);
  return { v: 1, e: b64uEncode(ephemeralPub), n: b64uEncode(nonce), ct: b64uEncode(ct) };
}

export function openAccountKeySealedToDevice(args: {
  keyId: string;
  accountPub: Bytes;
  recipientDeviceId: string;
  recipientPriv: Bytes;
  salt: Bytes;
  sealed: DeviceSeal;
}): AccountKey {
  return failClosed(() => {
    if (args.sealed.v !== 1) throw new AccountKeySealError();
    assertLen("accountPub", args.accountPub, KEY_LEN);
    assertLen("salt", args.salt, KEY_LEN);
    const ephemeralPub = b64uDecodeStrict(args.sealed.e, KEY_LEN);
    const shared = x25519SharedSecret(args.recipientPriv, ephemeralPub);
    const sealKey = hkdf(sha256, shared, args.salt, INFO_DEVICE_SEAL, KEY_LEN);
    const ad = deviceSealAd({
      keyId: args.keyId,
      recipientDeviceId: args.recipientDeviceId,
      accountPub: args.accountPub,
      ephemeralPub,
    });
    const priv = xchacha20poly1305(sealKey, b64uDecodeStrict(args.sealed.n, NONCE_LEN), ad).decrypt(
      b64uDecodeStrict(args.sealed.ct, SEALED_KEY_LEN),
    );
    return matchingAccountKey(args.keyId, priv, args.accountPub);
  });
}

function secretSealKey(keyId: string, secret: Bytes, purpose: SecretSealPurpose): Bytes {
  const { info, secretLength } = SECRET_SEAL_PURPOSES[purpose];
  assertLen(`${purpose} secret`, secret, secretLength);
  return hkdf(sha256, secret, uuidBytes(keyId), info, KEY_LEN);
}

export function sealAccountKeyToSecret(args: {
  accountKey: AccountKey;
  secret: Bytes;
  purpose: SecretSealPurpose;
  nonce?: Bytes;
}): SecretSeal {
  const sealKey = secretSealKey(args.accountKey.keyId, args.secret, args.purpose);
  const nonce = args.nonce ?? randomBytes(NONCE_LEN);
  assertLen("nonce", nonce, NONCE_LEN);
  const ad = concat(uuidBytes(args.accountKey.keyId), args.accountKey.pub);
  const ct = xchacha20poly1305(sealKey, nonce, ad).encrypt(args.accountKey.priv);
  return { v: 1, n: b64uEncode(nonce), ct: b64uEncode(ct) };
}

export function openAccountKeySealedToSecret(args: {
  keyId: string;
  accountPub: Bytes;
  secret: Bytes;
  purpose: SecretSealPurpose;
  sealed: SecretSeal;
}): AccountKey {
  return failClosed(() => {
    if (args.sealed.v !== 1) throw new AccountKeySealError();
    assertLen("accountPub", args.accountPub, KEY_LEN);
    const sealKey = secretSealKey(args.keyId, args.secret, args.purpose);
    const ad = concat(uuidBytes(args.keyId), args.accountPub);
    const priv = xchacha20poly1305(sealKey, b64uDecodeStrict(args.sealed.n, NONCE_LEN), ad).decrypt(
      b64uDecodeStrict(args.sealed.ct, SEALED_KEY_LEN),
    );
    return matchingAccountKey(args.keyId, priv, args.accountPub);
  });
}

function failClosed(open: () => AccountKey): AccountKey {
  try {
    return open();
  } catch {
    throw new AccountKeySealError();
  }
}

/** A recovered private key counts only when it is the key the account published. */
function matchingAccountKey(keyId: string, priv: Bytes, accountPub: Bytes): AccountKey {
  const accountKey = accountKeyFromPrivate(keyId, priv);
  if (!constantTimeEqual(accountKey.pub, accountPub)) throw new AccountKeySealError();
  return accountKey;
}

/** The Ed25519 seed every holder of the account key derives the same way. */
function accountSigningSeed(accountKey: AccountKey): Bytes {
  return hkdf(sha256, accountKey.priv, new Uint8Array(0), INFO_ACCOUNT_SIGNING, KEY_LEN);
}

/** The public half of the account signing key, published with the account key. */
export function accountSigningPublicKey(accountKey: AccountKey): Bytes {
  return ed25519.getPublicKey(accountSigningSeed(accountKey));
}

export interface AccountKeyProofInput {
  challengeId: string;
  userId: string;
  keyId: string;
  purpose: AccountKeyProofPurpose;
  challenge: Bytes;
}

/** Canonical bytes shared by account-key possession and recovery-code authority proofs. */
export function accountKeyProofStatement(input: AccountKeyProofInput): Bytes {
  assertLen("proof challenge", input.challenge, KEY_LEN);
  const purpose = ACCOUNT_KEY_PROOF_PURPOSES.indexOf(input.purpose);
  if (purpose < 0) throw new Error("unknown account-key proof purpose");
  return concat(
    ACCOUNT_KEY_PROOF_LABEL,
    new Uint8Array([0, purpose]),
    uuidBytes(input.challengeId),
    uuidBytes(input.userId),
    uuidBytes(input.keyId),
    input.challenge,
  );
}

export function signAccountKeyProof(accountKey: AccountKey, input: AccountKeyProofInput): string {
  return b64uEncode(ed25519.sign(accountKeyProofStatement(input), accountSigningSeed(accountKey)));
}

function recoverySigningSeed(recoverySecret: Bytes): Bytes {
  assertLen("recovery secret", recoverySecret, RECOVERY_SECRET_LEN);
  return hkdf(sha256, recoverySecret, new Uint8Array(0), RECOVERY_SIGNING_INFO, KEY_LEN);
}

export function recoverySigningPublicKey(recoverySecret: Bytes): Bytes {
  return ed25519.getPublicKey(recoverySigningSeed(recoverySecret));
}

export function signRecoveryProof(recoverySecret: Bytes, input: AccountKeyProofInput): string {
  return b64uEncode(
    ed25519.sign(accountKeyProofStatement(input), recoverySigningSeed(recoverySecret)),
  );
}

/** The bytes a certificate signs: the device id, its key and its kind. */
function certifiedStatement(deviceId: string, devicePub: Bytes, kind: DeviceKind): Bytes {
  assertLen("devicePub", devicePub, KEY_LEN);
  return concat(uuidBytes(deviceId), devicePub, ENC.encode(kind));
}

/**
 * Proves that this device key belongs to the account, to any holder of the
 * account key and to the broker, which checks it with the published signing key.
 */
export function certifyDevice(args: {
  accountKey: AccountKey;
  deviceId: string;
  devicePub: Bytes;
  kind: DeviceKind;
}): string {
  const statement = certifiedStatement(args.deviceId, args.devicePub, args.kind);
  return b64uEncode(ed25519.sign(statement, accountSigningSeed(args.accountKey)));
}

/** Any malformed input — id, key, encoding or signature — reads as not certified. */
export function verifyDeviceCertificate(args: {
  accountKey: AccountKey;
  deviceId: string;
  devicePub: Bytes;
  kind: DeviceKind;
  certificate: string;
}): boolean {
  try {
    const signature = b64uDecodeStrict(args.certificate, CERTIFICATE_LEN);
    const statement = certifiedStatement(args.deviceId, args.devicePub, args.kind);
    return ed25519.verify(signature, statement, accountSigningPublicKey(args.accountKey));
  } catch {
    return false;
  }
}

/** A fresh 32-byte value for either side of a device approval. */
export function generateAccessNonce(): Bytes {
  return randomBytes(KEY_LEN);
}

/**
 * What the requesting device publishes before it sees the approver's challenge:
 * its own key, the account key it fetched and its nonce, so none of the three
 * can be swapped or ground once the challenge is known.
 */
export function accessCommitment(args: {
  devicePub: Bytes;
  accountPub: Bytes;
  reveal: Bytes;
}): Bytes {
  assertLen("devicePub", args.devicePub, KEY_LEN);
  assertLen("accountPub", args.accountPub, KEY_LEN);
  assertLen("reveal", args.reveal, KEY_LEN);
  return sha256(concat(ACCESS_COMMIT_LABEL, args.devicePub, args.accountPub, args.reveal));
}

export function revealMatchesCommitment(args: {
  devicePub: Bytes;
  accountPub: Bytes;
  reveal: Bytes;
  commitment: Bytes;
}): boolean {
  try {
    return constantTimeEqual(accessCommitment(args), args.commitment);
  } catch {
    return false;
  }
}

/** Everything both screens must agree on before the approver releases the account key. */
export function accessTranscript(args: {
  requestId: string;
  devicePub: Bytes;
  accountPub: Bytes;
  challenge: Bytes;
  reveal: Bytes;
}): Bytes {
  assertLen("devicePub", args.devicePub, KEY_LEN);
  assertLen("accountPub", args.accountPub, KEY_LEN);
  assertLen("challenge", args.challenge, KEY_LEN);
  assertLen("reveal", args.reveal, KEY_LEN);
  return concat(
    uuidBytes(args.requestId),
    args.devicePub,
    args.accountPub,
    args.challenge,
    args.reveal,
  );
}

/** The six digits the user compares on the requesting and the approving device. */
export function accessMatchCode(transcript: Bytes): string {
  const digest = sha256(concat(ACCESS_MATCH_LABEL, transcript));
  const value = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0, false);
  return String(value % MATCH_CODE_MODULUS).padStart(MATCH_CODE_DIGITS, "0");
}

/** The salt that ties an approval's seal to the transcript both screens showed. */
export function accessSealSalt(transcript: Bytes): Bytes {
  return sha256(transcript);
}

// Crockford base32: no I, L, O or U, so a hand-copied code has no look-alikes.
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_LOOKALIKES: Readonly<Record<string, string>> = { I: "1", L: "1", O: "0" };
const BITS_PER_CHAR = 5;
const RECOVERY_CODE_CHARS = (RECOVERY_SECRET_LEN * 8) / BITS_PER_CHAR;
const RECOVERY_GROUP_LEN = 4;

/** A fresh recovery secret: the bytes a recovery code spells. */
export function generateRecoverySecret(): Bytes {
  return randomBytes(RECOVERY_SECRET_LEN);
}

/** The recovery code the user writes down: the secret in groups of four. */
export function formatRecoveryCode(secret: Bytes): string {
  assertLen("recovery secret", secret, RECOVERY_SECRET_LEN);
  let bits = 0;
  let value = 0;
  let chars = "";
  for (const byte of secret) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= BITS_PER_CHAR) {
      bits -= BITS_PER_CHAR;
      chars += RECOVERY_ALPHABET.charAt((value >>> bits) & 0x1f);
    }
    value &= (1 << bits) - 1;
  }
  const groups = chars.match(new RegExp(`.{${RECOVERY_GROUP_LEN}}`, "g")) ?? [];
  return groups.join("-");
}

/** The secret a typed recovery code stands for, forgiving case, spacing and look-alikes. */
export function parseRecoveryCode(input: string): Bytes {
  const chars = [...input.toUpperCase().replace(/[\s-]/g, "")].map(
    (char) => RECOVERY_LOOKALIKES[char] ?? char,
  );
  if (chars.length !== RECOVERY_CODE_CHARS) {
    throw new Error(`recovery code must have ${RECOVERY_CODE_CHARS} characters`);
  }
  const secret = new Uint8Array(RECOVERY_SECRET_LEN);
  let bits = 0;
  let value = 0;
  let offset = 0;
  for (const char of chars) {
    const index = RECOVERY_ALPHABET.indexOf(char);
    if (index < 0) throw new Error("recovery code has an invalid character");
    value = (value << BITS_PER_CHAR) | index;
    bits += BITS_PER_CHAR;
    if (bits >= 8) {
      bits -= 8;
      secret[offset] = (value >>> bits) & 0xff;
      offset += 1;
      value &= (1 << bits) - 1;
    }
  }
  return secret;
}
