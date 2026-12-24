import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  type AccountKey,
  type AccountKeyProofPurpose,
  accountKeyProofStatement,
  accountSigningPublicKey,
  openAccountKeySealedToSecret,
  parseRecoveryCode,
  recoverySigningPublicKey,
  type SecretSeal,
  sealAccountKeyToSecret,
} from "@/backend/shared/account-key.ts";
import type { AccountKeyRow, CortexCall } from "@/backend/shared/account-key-api.ts";
import { b64uDecodeStrict, b64uEncode, randomBytes } from "@/backend/shared/e2ee.ts";

export interface BrokerRequest {
  method: string;
  path: string;
  body: unknown;
  idempotencyKey: string | undefined;
}

interface PublishedRootState {
  row: AccountKeyRow;
  recoverySeal: SecretSeal;
  recoveryPublicKey: string;
  recoveryConfirmed: boolean;
}

interface Challenge {
  keyId: string;
  purpose: AccountKeyProofPurpose;
  challenge: Uint8Array;
  consumed: boolean;
}

export class BrokerRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The account-key writes a test can act around. */
export type BrokerWrite =
  | "create"
  | "replace_root"
  | "reset"
  | "replace_recovery"
  | "confirm_recovery";

/**
 * A broker double for the account-key routes: it verifies every proof the way
 * the broker does, creates a first key only while none exists, refuses a reused
 * idempotency key as `replay_detected`, and lets a test act around each write
 * (another device winning, an answer lost after commit).
 */
export class AccountKeyBroker {
  root: PublishedRootState | null = null;
  readonly requests: BrokerRequest[] = [];
  /** Runs when a write arrives, after its proof checked out and before it is decided. */
  beforeWrite: ((write: BrokerWrite) => void) | null = null;
  /** Runs after a write committed; throwing loses the answer. */
  afterWrite: ((write: BrokerWrite) => void) | null = null;
  /** Fails every account-key call while set, as a broker that went away. */
  unreachable = false;
  /** Devices the last root replacement or reset revoked. */
  devicesRevoked = 0;
  private readonly challenges = new Map<string, Challenge>();
  private readonly idempotencyKeys = new Set<string>();

  constructor(private readonly userId: string) {}

  /** Publishes `accountKey` as if another device had created it. */
  publishOther(accountKey: AccountKey): void {
    this.root = {
      row: rowOf(accountKey),
      recoverySeal: sealAccountKeyToSecret({
        accountKey,
        secret: randomBytes(15),
        purpose: "recovery",
      }),
      recoveryPublicKey: b64uEncode(randomBytes(32)),
      recoveryConfirmed: true,
    };
  }

  /** The key the recovery code opens from the copy the broker holds now. */
  openWithCode(code: string): AccountKey {
    const root = this.requireRoot();
    const secret = parseRecoveryCode(code);
    if (b64uEncode(recoverySigningPublicKey(secret)) !== root.recoveryPublicKey) {
      throw new Error("the code does not hold the published recovery authority");
    }
    return openAccountKeySealedToSecret({
      keyId: root.row.key_id,
      accountPub: b64uDecodeStrict(root.row.public_key, 32),
      secret,
      purpose: "recovery",
      sealed: root.recoverySeal,
    });
  }

  count(method: string, path: string): number {
    return this.requests.filter((entry) => entry.method === method && entry.path === path).length;
  }

  readonly call: CortexCall = async <T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> => this.handle(method, path, body, idempotencyKey) as T;

  handle(method: string, path: string, body: unknown, idempotencyKey?: string): unknown {
    this.requests.push({ method, path, body, idempotencyKey });
    if (this.unreachable && path.startsWith("/v1/account-key")) {
      throw new Error("broker unreachable");
    }
    if (method !== "GET" && path.startsWith("/v1/account-key")) {
      if (!idempotencyKey) throw new BrokerRefusal("validation_failed", "Idempotency-Key required");
      if (this.idempotencyKeys.has(idempotencyKey)) {
        throw new BrokerRefusal("replay_detected", "replay detected");
      }
      this.idempotencyKeys.add(idempotencyKey);
    }
    const route = `${method} ${path}`;
    if (route === "GET /v1/account-key") return { key: this.root?.row ?? null };
    if (route === "POST /v1/account-key/challenges") return this.challenge(body);
    if (route === "POST /v1/account-key") return this.create(body);
    if (route === "PUT /v1/account-key") return this.replaceRoot(body);
    if (route === "POST /v1/account-key/reset") return this.reset(body);
    if (route === "GET /v1/account-key/recovery") {
      const root = this.requireRoot();
      return {
        key_id: root.row.key_id,
        public_key: root.row.public_key,
        recovery_seal: root.recoverySeal,
        recovery_confirmed: root.recoveryConfirmed,
      };
    }
    if (route === "PUT /v1/account-key/recovery") return this.replaceRecovery(body);
    if (route === "POST /v1/account-key/recovery/confirm") return this.confirmRecovery(body);
    if (route === "GET /v1/account-key/requests") return [];
    if (route === "GET /v1/environments") return [];
    if (method === "PUT" && path.endsWith("/certificate")) return {};
    if (route === "POST /v1/environments") return {};
    throw new Error(`unexpected ${route}`);
  }

  private requireRoot(): PublishedRootState {
    if (!this.root) throw new BrokerRefusal("not_found", "account key not found");
    return this.root;
  }

  private challenge(body: unknown): unknown {
    const { key_id, purpose } = body as { key_id: string; purpose: AccountKeyProofPurpose };
    if (purpose === "create" && this.root) {
      throw new BrokerRefusal("conflict", "account key already exists");
    }
    const id = crypto.randomUUID();
    const challenge = randomBytes(32);
    this.challenges.set(id, { keyId: key_id, purpose, challenge, consumed: false });
    return {
      challenge_id: id,
      challenge: b64uEncode(challenge),
      key_id,
      purpose,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    };
  }

  private consumeProof(
    proof: { challenge_id: string; signature: string },
    expected: { keyId: string; purpose: AccountKeyProofPurpose; signingPublicKey: string },
  ): void {
    const challenge = this.verifyProof(proof, expected);
    if (challenge.consumed) throw new BrokerRefusal("replay_detected", "replay detected");
    challenge.consumed = true;
  }

  private verifyProof(
    proof: { challenge_id: string; signature: string },
    expected: { keyId: string; purpose: AccountKeyProofPurpose; signingPublicKey: string },
  ): Challenge {
    const challenge = this.challenges.get(proof.challenge_id);
    if (
      !challenge ||
      challenge.keyId !== expected.keyId ||
      challenge.purpose !== expected.purpose
    ) {
      throw new BrokerRefusal("validation_failed", "proof does not match a challenge");
    }
    const statement = accountKeyProofStatement({
      challengeId: proof.challenge_id,
      userId: this.userId,
      keyId: expected.keyId,
      purpose: expected.purpose,
      challenge: challenge.challenge,
    });
    const valid = ed25519.verify(
      b64uDecodeStrict(proof.signature, 64),
      statement,
      b64uDecodeStrict(expected.signingPublicKey, 32),
    );
    if (!valid) throw new BrokerRefusal("validation_failed", "invalid proof");
    return challenge;
  }

  private create(body: unknown): unknown {
    const input = body as RootMaterial & { proof: { challenge_id: string; signature: string } };
    this.consumeProof(input.proof, {
      keyId: input.key_id,
      purpose: "create",
      signingPublicKey: input.signing_public_key,
    });
    this.beforeWrite?.("create");
    if (this.root) throw new BrokerRefusal("conflict", "account key already exists");
    this.root = rootOf(input);
    this.afterWrite?.("create");
    return this.root.row;
  }

  private replaceRoot(body: unknown): unknown {
    const current = this.requireRoot();
    const input = body as RootMaterial & {
      authority_proof: { type: string; challenge_id: string; signature: string };
      possession_signature: string;
    };
    if (input.authority_proof.type !== "account_key") {
      throw new BrokerRefusal("forbidden", "authority");
    }
    this.consumeProof(input.authority_proof, {
      keyId: input.key_id,
      purpose: "replace_root",
      signingPublicKey: current.row.signing_public_key,
    });
    this.verifyProof(
      { challenge_id: input.authority_proof.challenge_id, signature: input.possession_signature },
      { keyId: input.key_id, purpose: "replace_root", signingPublicKey: input.signing_public_key },
    );
    this.beforeWrite?.("replace_root");
    this.root = rootOf(input);
    this.afterWrite?.("replace_root");
    return { ...this.root.row, devices_revoked: this.devicesRevoked };
  }

  private reset(body: unknown): unknown {
    this.requireRoot();
    const input = body as RootMaterial & {
      proof: { challenge_id: string; signature: string };
      acknowledge_data_loss: string;
    };
    if (input.acknowledge_data_loss !== "ERASE_UNREADABLE_DATA") {
      throw new BrokerRefusal("validation_failed", "acknowledgement");
    }
    this.consumeProof(input.proof, {
      keyId: input.key_id,
      purpose: "reset",
      signingPublicKey: input.signing_public_key,
    });
    this.beforeWrite?.("reset");
    this.root = rootOf(input);
    this.afterWrite?.("reset");
    return { ...this.root.row, devices_revoked: this.devicesRevoked };
  }

  private replaceRecovery(body: unknown): unknown {
    const root = this.requireRoot();
    const input = body as {
      key_id: string;
      recovery_seal: SecretSeal;
      recovery_public_key: string;
      proof: { type: string; challenge_id: string; signature: string };
    };
    if (input.proof.type !== "account_key") throw new BrokerRefusal("forbidden", "authority");
    this.consumeProof(input.proof, {
      keyId: root.row.key_id,
      purpose: "replace_recovery",
      signingPublicKey: root.row.signing_public_key,
    });
    this.beforeWrite?.("replace_recovery");
    root.recoverySeal = input.recovery_seal;
    root.recoveryPublicKey = input.recovery_public_key;
    this.afterWrite?.("replace_recovery");
    return { key_id: root.row.key_id, updated_at: new Date().toISOString() };
  }

  private confirmRecovery(body: unknown): unknown {
    const root = this.requireRoot();
    const input = body as { proof: { type: string; challenge_id: string; signature: string } };
    this.consumeProof(input.proof, {
      keyId: root.row.key_id,
      purpose: "confirm_recovery",
      signingPublicKey: root.row.signing_public_key,
    });
    this.beforeWrite?.("confirm_recovery");
    root.recoveryConfirmed = true;
    this.afterWrite?.("confirm_recovery");
    return { key_id: root.row.key_id, confirmed_at: new Date().toISOString() };
  }
}

interface RootMaterial {
  key_id: string;
  public_key: string;
  signing_public_key: string;
  recovery_seal: SecretSeal;
  recovery_public_key: string;
  current_device_id: string;
}

function rootOf(input: RootMaterial): PublishedRootState {
  return {
    row: {
      key_id: input.key_id,
      public_key: input.public_key,
      signing_public_key: input.signing_public_key,
      created_at: new Date().toISOString(),
    },
    recoverySeal: input.recovery_seal,
    recoveryPublicKey: input.recovery_public_key,
    recoveryConfirmed: false,
  };
}

export function rowOf(accountKey: AccountKey): AccountKeyRow {
  return {
    key_id: accountKey.keyId,
    public_key: b64uEncode(accountKey.pub),
    signing_public_key: b64uEncode(accountSigningPublicKey(accountKey)),
    created_at: new Date().toISOString(),
  };
}

/** Every spelling of a recovery code's secret a file could hold it in. */
export function recoveryCodeSpellings(code: string): string[] {
  const secret = parseRecoveryCode(code);
  return [
    code,
    code.replaceAll("-", ""),
    code.toLowerCase(),
    b64uEncode(secret),
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("hex"),
  ];
}

/** The files under `root` that hold any of `needles`. */
export function filesHolding(root: string, needles: readonly string[]): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      const content = readFileSync(path, "latin1");
      if (needles.some((needle) => content.includes(needle))) hits.push(path);
    }
  };
  walk(root);
  return hits;
}

/**
 * A pending-root file as an older build wrote it: a valid proposed root beside
 * a recovery secret and retry keys. Returns the secret's encoding to search for.
 */
export function seedLegacyPendingFile(
  path: string,
  userId: string,
  root: { purpose: string; sourceKeyId: string | null; accountKey: AccountKey },
): string {
  const secret = b64uEncode(randomBytes(15));
  const legacy = {
    version: 1,
    users: {
      [userId]: {
        root: {
          purpose: root.purpose,
          source_key_id: root.sourceKeyId,
          key_id: root.accountKey.keyId,
          account_priv_b64: b64uEncode(root.accountKey.priv),
          recovery_secret_b64: secret,
          challenge_idempotency_key: crypto.randomUUID(),
          mutation_idempotency_key: crypto.randomUUID(),
          published: false,
        },
        recovery: { key_id: root.accountKey.keyId, recovery_secret_b64: secret },
        confirmation: { key_id: root.accountKey.keyId },
      },
    },
  };
  writeFileSync(path, JSON.stringify(legacy));
  return secret;
}
