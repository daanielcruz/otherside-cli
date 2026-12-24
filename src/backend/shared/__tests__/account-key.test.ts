import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { encodeQrV4 } from "@/backend/app/qr-payload.ts";
import {
  ACCOUNT_KEY_PROOF_PURPOSES,
  type AccountKey,
  type AccountKeyProofInput,
  AccountKeySealError,
  accessCommitment,
  accessMatchCode,
  accessSealSalt,
  accessTranscript,
  accountKeyFromPrivate,
  accountKeyProofStatement,
  accountSigningPublicKey,
  certifyDevice,
  type DeviceSeal,
  formatRecoveryCode,
  openAccountKeySealedToDevice,
  openAccountKeySealedToSecret,
  parseRecoveryCode,
  recoverySigningPublicKey,
  revealMatchesCommitment,
  type SecretSeal,
  sealAccountKeyToDevice,
  sealAccountKeyToSecret,
  signAccountKeyProof,
  signRecoveryProof,
  verifyDeviceCertificate,
} from "@/backend/shared/account-key.ts";
import { isDeviceKind } from "@/backend/shared/device-kind.ts";
import {
  b64uDecode,
  b64uDecodeStrict,
  b64uEncode,
  concat,
  constantTimeEqual,
  hexToBytes,
  uuidBytes,
  x25519SharedSecret,
} from "@/backend/shared/e2ee.ts";
import vectors from "./account-key-vectors.json";

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const SHARED_DIR = join(import.meta.dir, "..");
const ENC = new TextEncoder();

const account = accountKeyFromPrivate(
  vectors.accountKey.keyId,
  hexToBytes(vectors.accountKey.privHex),
);
const deviceVector = vectors.sealToDevice;
const deviceSealed = deviceVector.sealed as DeviceSeal;
const recoveryVector = vectors.sealToSecret.recovery;
const recoverySealed = recoveryVector.sealed as SecretSeal;
const handoffVector = vectors.sealToSecret.handoff;
const handoffSealed = handoffVector.sealed as SecretSeal;
const OTHER_ID = "00000000-0000-4000-8000-000000000001";
const proof = vectors.proofOfPossession;
const proofPurposeVectors = proof.purposes.map((vector) => {
  const purpose = ACCOUNT_KEY_PROOF_PURPOSES.find((known) => known === vector.purpose);
  if (!purpose) throw new Error(`unknown purpose ${vector.purpose}`);
  return { ...vector, purpose };
});
const nonCanonical = vectors.nonCanonicalEncodings;
const recoverySecret = hexToBytes(vectors.recoveryCode.secretHex);

function proofInput(overrides: Partial<AccountKeyProofInput>): AccountKeyProofInput {
  return {
    challengeId: proof.challengeId,
    userId: proof.userId,
    keyId: proof.keyId,
    purpose: "create",
    challenge: hexToBytes(proof.challengeHex),
    ...overrides,
  };
}

function openDeviceSeal(overrides: Partial<Parameters<typeof openAccountKeySealedToDevice>[0]>) {
  return openAccountKeySealedToDevice({
    keyId: account.keyId,
    accountPub: account.pub,
    recipientDeviceId: deviceVector.recipientDeviceId,
    recipientPriv: hexToBytes(deviceVector.recipientPrivHex),
    salt: hexToBytes(deviceVector.saltHex),
    sealed: deviceSealed,
    ...overrides,
  });
}

function openRecoverySeal(overrides: Partial<Parameters<typeof openAccountKeySealedToSecret>[0]>) {
  return openAccountKeySealedToSecret({
    keyId: account.keyId,
    accountPub: account.pub,
    secret: hexToBytes(recoveryVector.secretHex),
    purpose: "recovery",
    sealed: recoverySealed,
    ...overrides,
  });
}

function flipLastByte(encoded: string): string {
  const bytes = b64uDecode(encoded);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0x01;
  return b64uEncode(bytes);
}

function expectSealError(open: () => unknown): void {
  expect(open).toThrow(AccountKeySealError);
  expect(open).toThrow("account key seal could not be opened");
}

describe("account key vectors", () => {
  test("derives the account public key from its private key", () => {
    expect(hex(account.pub)).toBe(vectors.accountKey.pubHex);
  });

  test("seals to a device and opens back to the account key", () => {
    const sealed = sealAccountKeyToDevice({
      accountKey: account,
      recipientDeviceId: deviceVector.recipientDeviceId,
      recipientPub: hexToBytes(deviceVector.recipientPubHex),
      salt: hexToBytes(deviceVector.saltHex),
      ephemeralPriv: hexToBytes(deviceVector.ephemeralPrivHex),
      nonce: hexToBytes(deviceVector.nonceHex),
    });
    expect(sealed).toEqual(deviceSealed);
    expect(hex(openDeviceSeal({}).priv)).toBe(vectors.accountKey.privHex);
  });

  test("seals to the recovery and the handoff secret", () => {
    for (const [purpose, vector] of [
      ["recovery", recoveryVector],
      ["handoff", handoffVector],
    ] as const) {
      const sealed = sealAccountKeyToSecret({
        accountKey: account,
        secret: hexToBytes(vector.secretHex),
        purpose,
        nonce: hexToBytes(vector.nonceHex),
      });
      expect(sealed).toEqual(vector.sealed as SecretSeal);
      const opened = openAccountKeySealedToSecret({
        keyId: account.keyId,
        accountPub: account.pub,
        secret: hexToBytes(vector.secretHex),
        purpose,
        sealed,
      });
      expect(hex(opened.priv)).toBe(vectors.accountKey.privHex);
    }
  });

  test("derives the account signing key the broker verifies certificates with", () => {
    expect(hex(accountSigningPublicKey(account))).toBe(vectors.accountKey.signingPublicKeyHex);
  });

  test("numbers the proof purposes in the order the vectors pin", () => {
    expect(proofPurposeVectors.map((vector) => vector.purpose)).toEqual([
      ...ACCOUNT_KEY_PROOF_PURPOSES,
    ]);
  });

  test.each(
    proofPurposeVectors,
  )("reproduces the $purpose statement and its account-key and recovery-code signatures", (vector) => {
    const input = proofInput({ purpose: vector.purpose });
    expect(hex(accountKeyProofStatement(input))).toBe(vector.statementHex);
    expect(signAccountKeyProof(account, input)).toBe(vector.accountSignature);
    expect(hex(recoverySigningPublicKey(recoverySecret))).toBe(proof.recoveryPublicKeyHex);
    expect(signRecoveryProof(recoverySecret, input)).toBe(vector.recoverySignature);
  });

  test.each(
    proofPurposeVectors,
  )("a $purpose signature verifies under no other purpose", (vector) => {
    const signingPub = accountSigningPublicKey(account);
    for (const other of proofPurposeVectors) {
      const statement = hexToBytes(other.statementHex);
      const verifies = ed25519.verify(b64uDecode(vector.accountSignature), statement, signingPub);
      expect(verifies).toBe(other.purpose === vector.purpose);
    }
  });

  test("certifies a device of every kind", () => {
    for (const vector of vectors.deviceCertificates) {
      if (!isDeviceKind(vector.kind)) throw new Error(`unknown kind ${vector.kind}`);
      const fields = {
        accountKey: account,
        deviceId: vector.deviceId,
        devicePub: hexToBytes(vector.devicePubHex),
        kind: vector.kind,
      };
      expect(certifyDevice(fields)).toBe(vector.certificate);
      expect(verifyDeviceCertificate({ ...fields, certificate: vector.certificate })).toBe(true);
    }
  });

  test("computes the approval commitment, transcript, match code and seal salt", () => {
    const access = vectors.access;
    const reveal = hexToBytes(access.revealHex);
    const devicePub = hexToBytes(access.devicePubHex);
    const commitment = accessCommitment({ devicePub, accountPub: account.pub, reveal });
    expect(hex(commitment)).toBe(access.commitmentHex);
    expect(
      revealMatchesCommitment({ devicePub, accountPub: account.pub, reveal, commitment }),
    ).toBe(true);
    const transcript = accessTranscript({
      requestId: access.requestId,
      devicePub: hexToBytes(access.devicePubHex),
      accountPub: account.pub,
      challenge: hexToBytes(access.challengeHex),
      reveal,
    });
    expect(hex(transcript)).toBe(access.transcriptHex);
    expect(accessMatchCode(transcript)).toBe(access.matchCode);
    expect(accessMatchCode(transcript)).toMatch(/^\d{6}$/);
    expect(hex(accessSealSalt(transcript))).toBe(access.sealSaltHex);
  });

  test("formats and parses the recovery code, forgiving case, spacing and look-alikes", () => {
    const recovery = vectors.recoveryCode;
    expect(formatRecoveryCode(hexToBytes(recovery.secretHex))).toBe(recovery.code);
    expect(recovery.code).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(hex(parseRecoveryCode(recovery.code))).toBe(recovery.secretHex);
    expect(hex(parseRecoveryCode(recovery.typedInput))).toBe(recovery.secretHex);
    expect(hex(parseRecoveryCode(recovery.lookalike.input))).toBe(recovery.lookalike.secretHex);
    expect(formatRecoveryCode(hexToBytes(recovery.lookalike.secretHex))).toBe(
      recovery.lookalike.code,
    );
    for (const input of recovery.invalidInputs) expect(() => parseRecoveryCode(input)).toThrow();
  });

  test("encodes the v4 pairing QR", () => {
    const qr = vectors.qrV4;
    const payload = encodeQrV4({
      deviceId: qr.deviceId,
      pub: hexToBytes(qr.pubHex),
      nonce: hexToBytes(qr.nonceHex),
      fingerprintHex: qr.fingerprintHex,
      userCode: qr.userCode,
      linkSecret: hexToBytes(qr.linkSecretHex),
    });
    expect(payload).toBe(qr.payload);
  });
});

describe("opening a seal fails closed with one error", () => {
  test("a device seal rejects every wrong binding", () => {
    const otherPriv = sha256(ENC.encode("other device"));
    const cases: Array<Partial<Parameters<typeof openAccountKeySealedToDevice>[0]>> = [
      { keyId: OTHER_ID },
      { recipientDeviceId: OTHER_ID },
      { accountPub: x25519.getPublicKey(otherPriv) },
      { salt: sha256(ENC.encode("other salt")) },
      { recipientPriv: otherPriv },
      { sealed: { ...deviceSealed, ct: flipLastByte(deviceSealed.ct) } },
      { sealed: { ...deviceSealed, n: flipLastByte(deviceSealed.n) } },
      { sealed: { ...deviceSealed, e: b64uEncode(x25519.getPublicKey(otherPriv)) } },
    ];
    for (const overrides of cases) expectSealError(() => openDeviceSeal(overrides));
  });

  test("a secret seal rejects a wrong secret, key id or tampered ciphertext", () => {
    expectSealError(() => openRecoverySeal({ secret: new Uint8Array(15).fill(9) }));
    expectSealError(() => openRecoverySeal({ keyId: OTHER_ID }));
    expectSealError(() =>
      openRecoverySeal({ sealed: { ...recoverySealed, ct: flipLastByte(recoverySealed.ct) } }),
    );
  });

  test("a seal that opens to a key other than the published one is rejected", () => {
    const impostor: AccountKey = {
      keyId: account.keyId,
      priv: sha256(ENC.encode("impostor")),
      pub: account.pub,
    };
    const sealed = sealAccountKeyToSecret({
      accountKey: impostor,
      secret: hexToBytes(recoveryVector.secretHex),
      purpose: "recovery",
    });
    expectSealError(() => openRecoverySeal({ sealed }));
  });

  test("an unknown envelope version is rejected", () => {
    expectSealError(() =>
      openDeviceSeal({ sealed: { ...deviceSealed, v: 2 } as unknown as DeviceSeal }),
    );
    expectSealError(() =>
      openRecoverySeal({ sealed: { ...recoverySealed, v: 2 } as unknown as SecretSeal }),
    );
  });

  test("padded, non-canonical, foreign-alphabet or wrong-length fields are rejected", () => {
    const lastChar = deviceSealed.ct.slice(-1);
    const nonCanonical = `${deviceSealed.ct.slice(0, -1)}${lastChar === "A" ? "B" : "A"}`;
    const fields: Array<Partial<DeviceSeal>> = [
      { ct: `${deviceSealed.ct}=` },
      { ct: nonCanonical },
      { ct: deviceSealed.ct.replace(/[-_]/, "+") || `+${deviceSealed.ct.slice(1)}` },
      { ct: deviceSealed.ct.slice(0, -4) },
      { n: deviceSealed.n.slice(0, -2) },
      { e: deviceSealed.e.slice(0, -2) },
    ];
    for (const field of fields) {
      expectSealError(() => openDeviceSeal({ sealed: { ...deviceSealed, ...field } }));
    }
  });
});

describe("input lengths", () => {
  const recipientPub = hexToBytes(deviceVector.recipientPubHex);
  const salt = hexToBytes(deviceVector.saltHex);

  test("sealing refuses a short key, salt, nonce or secret", () => {
    const seal = (overrides: Partial<Parameters<typeof sealAccountKeyToDevice>[0]>) =>
      sealAccountKeyToDevice({
        accountKey: account,
        recipientDeviceId: deviceVector.recipientDeviceId,
        recipientPub,
        salt,
        ...overrides,
      });
    expect(() => seal({ recipientPub: recipientPub.slice(1) })).toThrow();
    expect(() => seal({ salt: salt.slice(1) })).toThrow();
    expect(() => seal({ nonce: new Uint8Array(23) })).toThrow();
    expect(() => seal({ ephemeralPriv: new Uint8Array(31) })).toThrow();
    expect(() =>
      sealAccountKeyToSecret({
        accountKey: account,
        secret: new Uint8Array(32),
        purpose: "recovery",
      }),
    ).toThrow();
    expect(() =>
      sealAccountKeyToSecret({
        accountKey: account,
        secret: new Uint8Array(15),
        purpose: "handoff",
      }),
    ).toThrow();
    expect(() => accountKeyFromPrivate(account.keyId, new Uint8Array(31))).toThrow();
  });

  test("approval values must be 32 bytes", () => {
    const value = new Uint8Array(32).fill(4);
    const base = {
      requestId: vectors.access.requestId,
      devicePub: value,
      accountPub: value,
      challenge: value,
      reveal: value,
    };
    for (const field of ["devicePub", "accountPub", "challenge", "reveal"] as const) {
      expect(() => accessTranscript({ ...base, [field]: value.slice(1) })).toThrow();
    }
    const committed = { devicePub: value, accountPub: value, reveal: value };
    for (const field of ["devicePub", "accountPub", "reveal"] as const) {
      expect(() => accessCommitment({ ...committed, [field]: value.slice(1) })).toThrow();
    }
    const commitment = accessCommitment(committed);
    expect(revealMatchesCommitment({ ...committed, reveal: value.slice(1), commitment })).toBe(
      false,
    );
    expect(revealMatchesCommitment({ ...committed, commitment: commitment.slice(1) })).toBe(false);
  });

  test("a commitment binds the requester's key, the account key and the nonce", () => {
    const access = vectors.access;
    const committed = {
      devicePub: hexToBytes(access.devicePubHex),
      accountPub: account.pub,
      reveal: hexToBytes(access.revealHex),
    };
    const commitment = accessCommitment(committed);
    const other = new Uint8Array(32).fill(9);
    for (const field of ["devicePub", "accountPub", "reveal"] as const) {
      expect(revealMatchesCommitment({ ...committed, [field]: other, commitment })).toBe(false);
    }
  });

  test("a certificate must be exactly 64 canonical bytes", () => {
    const vector = vectors.deviceCertificates[0];
    if (!vector || !isDeviceKind(vector.kind)) throw new Error("missing certificate vector");
    const fields = {
      accountKey: account,
      deviceId: vector.deviceId,
      devicePub: hexToBytes(vector.devicePubHex),
      kind: vector.kind,
    };
    const short = b64uEncode(b64uDecode(vector.certificate).slice(1));
    expect(verifyDeviceCertificate({ ...fields, certificate: short })).toBe(false);
    expect(verifyDeviceCertificate({ ...fields, certificate: `${vector.certificate}=` })).toBe(
      false,
    );
    expect(verifyDeviceCertificate({ ...fields, certificate: "not base64url!" })).toBe(false);
    expect(
      verifyDeviceCertificate({
        ...fields,
        devicePub: new Uint8Array(31),
        certificate: vector.certificate,
      }),
    ).toBe(false);
    expect(
      verifyDeviceCertificate({
        ...fields,
        deviceId: "not-a-uuid",
        certificate: vector.certificate,
      }),
    ).toBe(false);
  });

  test("a certificate made with another account key does not verify", () => {
    const vector = vectors.deviceCertificates[0];
    if (!vector || !isDeviceKind(vector.kind)) throw new Error("missing certificate vector");
    const other = accountKeyFromPrivate(account.keyId, new Uint8Array(32).fill(5));
    expect(
      verifyDeviceCertificate({
        accountKey: other,
        deviceId: vector.deviceId,
        devicePub: hexToBytes(vector.devicePubHex),
        kind: vector.kind,
        certificate: vector.certificate,
      }),
    ).toBe(false);
  });

  test("a recovery secret is 15 bytes and its code is 24 characters", () => {
    expect(() => formatRecoveryCode(new Uint8Array(16))).toThrow();
    expect(() => parseRecoveryCode("0000-0000-0000-0000-0000-000")).toThrow();
  });

  test("strict base64url accepts only canonical unpadded text of the expected length", () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const encoded = b64uEncode(bytes);
    expect(b64uDecodeStrict(encoded, 4)).toEqual(bytes);
    expect(() => b64uDecodeStrict(`${encoded}==`, 4)).toThrow();
    expect(() => b64uDecodeStrict(encoded, 5)).toThrow();
    expect(() => b64uDecodeStrict("AQID+A", 4)).toThrow();
    expect(() => b64uDecodeStrict("AQIDBB", 4)).toThrow();
    expect(() => b64uDecodeStrict("A", 0)).toThrow();
  });

  test("ids and hex must be well formed", () => {
    expect(() => uuidBytes("1g000000-0000-4000-8000-000000000000")).toThrow();
    expect(() => hexToBytes("0g")).toThrow();
  });

  test.each(nonCanonical.uuids)("a signed statement refuses the id spelling %s", (id) => {
    expect(() => uuidBytes(id)).toThrow();
    for (const slot of ["challengeId", "userId", "keyId"] as const) {
      expect(() => accountKeyProofStatement(proofInput({ [slot]: id }))).toThrow();
    }
  });

  test.each(nonCanonical.challengeHex)("a statement refuses the challenge %s", (challengeHex) => {
    expect(() =>
      accountKeyProofStatement(proofInput({ challenge: hexToBytes(challengeHex) })),
    ).toThrow();
  });

  test.each(nonCanonical.base64url)("strict base64url refuses a $name value", ({
    value,
    length,
  }) => {
    expect(() => b64uDecodeStrict(value, length)).toThrow();
  });

  test("the single canonical lower-case id spelling encodes to 16 bytes", () => {
    expect(hex(uuidBytes("7f3c2a10-5b4e-4d6a-9c8b-1e2f3a4b5c6d"))).toBe(
      "7f3c2a105b4e4d6a9c8b1e2f3a4b5c6d",
    );
  });
});

describe("low-order public keys", () => {
  const lowOrderPoints = [
    new Uint8Array(32),
    hexToBytes(`01${"00".repeat(31)}`),
    hexToBytes("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"),
    hexToBytes(`ec${"ff".repeat(30)}7f`),
  ];

  test("agreement refuses every low-order point", () => {
    for (const point of lowOrderPoints) {
      expect(() => x25519SharedSecret(account.priv, point)).toThrow();
    }
  });

  test("sealing to or opening from a low-order key fails", () => {
    for (const point of lowOrderPoints) {
      expect(() =>
        sealAccountKeyToDevice({
          accountKey: account,
          recipientDeviceId: deviceVector.recipientDeviceId,
          recipientPub: point,
          salt: hexToBytes(deviceVector.saltHex),
        }),
      ).toThrow();
      expectSealError(() => openDeviceSeal({ sealed: { ...deviceSealed, e: b64uEncode(point) } }));
    }
  });
});

describe("comparisons and randomness", () => {
  afterEach(() => {
    spyOn(crypto, "getRandomValues").mockRestore();
  });

  test("the constant-time comparison inspects every byte", () => {
    const a = new Uint8Array(32).fill(5);
    const first = a.slice();
    first[0] = 6;
    const last = a.slice();
    last[31] = 6;
    expect(constantTimeEqual(a, a.slice())).toBe(true);
    expect(constantTimeEqual(a, first)).toBe(false);
    expect(constantTimeEqual(a, last)).toBe(false);
    expect(constantTimeEqual(a, a.slice(1))).toBe(false);
  });

  test("seals draw fresh randomness from the platform generator", () => {
    const random = spyOn(crypto, "getRandomValues");
    const seal = () =>
      sealAccountKeyToDevice({
        accountKey: account,
        recipientDeviceId: deviceVector.recipientDeviceId,
        recipientPub: hexToBytes(deviceVector.recipientPubHex),
        salt: hexToBytes(deviceVector.saltHex),
      });
    const first = seal();
    const second = seal();
    expect(random).toHaveBeenCalledTimes(4);
    expect(first.e).not.toBe(second.e);
    expect(first.n).not.toBe(second.n);
  });

  test("no key material comes from Math.random", () => {
    for (const file of ["account-key.ts", "e2ee.ts"]) {
      expect(readFileSync(join(SHARED_DIR, file), "utf8")).not.toContain("Math.random");
    }
  });
});

describe("domain separation", () => {
  test("every key-derivation label names exactly one purpose", () => {
    const source = ["account-key.ts", "e2ee.ts"]
      .map((file) => readFileSync(join(SHARED_DIR, file), "utf8"))
      .join("\n");
    const labels = [...source.matchAll(/"otherside\/[a-z0-9-]+\/v\d+\/?"/g)].map((m) => m[0]);
    expect(labels.length).toBeGreaterThan(8);
    expect(new Set(labels).size).toBe(labels.length);
  });

  test("a recovery seal does not open as a handoff seal, nor the reverse", () => {
    expectSealError(() =>
      openAccountKeySealedToSecret({
        keyId: account.keyId,
        accountPub: account.pub,
        secret: hexToBytes(handoffVector.secretHex),
        purpose: "handoff",
        sealed: recoverySealed,
      }),
    );
    expectSealError(() =>
      openAccountKeySealedToSecret({
        keyId: account.keyId,
        accountPub: account.pub,
        secret: hexToBytes(recoveryVector.secretHex),
        purpose: "recovery",
        sealed: handoffSealed,
      }),
    );
  });

  test("the same secret under the other purpose's label opens neither seal", () => {
    const open = (secretHex: string, label: string, sealed: SecretSeal) => {
      const key = hkdf(
        sha256,
        hexToBytes(secretHex),
        uuidBytes(account.keyId),
        ENC.encode(label),
        32,
      );
      const ad = concat(uuidBytes(account.keyId), account.pub);
      return xchacha20poly1305(key, b64uDecode(sealed.n), ad).decrypt(b64uDecode(sealed.ct));
    };
    expect(() =>
      open(recoveryVector.secretHex, "otherside/account-key-handoff/v1", recoverySealed),
    ).toThrow();
    expect(() =>
      open(handoffVector.secretHex, "otherside/account-key-recovery/v1", handoffSealed),
    ).toThrow();
    expect(
      hex(open(recoveryVector.secretHex, "otherside/account-key-recovery/v1", recoverySealed)),
    ).toBe(vectors.accountKey.privHex);
  });

  test("a certificate for one kind does not verify as another", () => {
    const cli = vectors.deviceCertificates.find((vector) => vector.kind === "cli");
    if (!cli) throw new Error("missing cli certificate vector");
    const fields = {
      accountKey: account,
      deviceId: cli.deviceId,
      devicePub: hexToBytes(cli.devicePubHex),
      certificate: cli.certificate,
    };
    expect(verifyDeviceCertificate({ ...fields, kind: "cli" })).toBe(true);
    expect(verifyDeviceCertificate({ ...fields, kind: "app" })).toBe(false);
    expect(verifyDeviceCertificate({ ...fields, kind: "design_web" })).toBe(false);
    expect(verifyDeviceCertificate({ ...fields, deviceId: OTHER_ID, kind: "cli" })).toBe(false);
  });
});
