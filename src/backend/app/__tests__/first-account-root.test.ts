import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountKeyBroker,
  filesHolding,
  recoveryCodeSpellings,
} from "@/backend/app/__tests__/account-key-broker.ts";
import {
  confirmCurrentRecoveryCode,
  createFirstAccountRoot,
  issueRecoveryCode,
  settleAccountRoot,
} from "@/backend/app/account-root.ts";
import { accountKeyFromPrivate, accountSigningPublicKey } from "@/backend/shared/account-key.ts";
import {
  accountCortexCall,
  type CortexCall,
  fetchAccountKey,
} from "@/backend/shared/account-key-api.ts";
import { hasUnconfirmedRecoveryCode, loadAccountKey } from "@/backend/shared/account-key-store.ts";
import { loadAccountRootCandidate } from "@/backend/shared/account-root-candidate-store.ts";
import { saveAuth } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import { b64uDecodeStrict } from "@/backend/shared/e2ee.ts";
import { remoteHome } from "@/backend/shared/paths.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const USER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER_ID = "99999999-8888-4777-8666-555555555555";

function signIn(userId = USER_ID, scope = "full"): void {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: userId, scp: scope })).toString("base64url");
  saveAuth({
    accessToken: `${header}.${claims}.signature`,
    refreshToken: "refresh-placeholder",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
}

function otherDeviceKey() {
  return accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(9));
}

describe("creating the account's first key on this CLI", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;
  let broker: AccountKeyBroker;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "first-account-root-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signIn();
    broker = new AccountKeyBroker(USER_ID);
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  const create = () => createFirstAccountRoot({ device: ensureDevice(), call: broker.call });

  /** The broker commits the creation, then the process ends before it hears back. */
  const crashAfterPublishing = () => {
    broker.afterWrite = () => {
      broker.unreachable = true;
      throw new Error("process ended");
    };
  };

  test("publishes with a create proof and stores the key bound and flagged unconfirmed", async () => {
    const result = await create();
    if (result.outcome !== "created") throw new Error("expected a created key");

    const held = loadAccountKey();
    expect(held?.keyId).toBe(broker.root?.row.key_id);
    expect(broker.openWithCode(result.recoveryCode).priv).toEqual(held!.priv);
    expect(b64uDecodeStrict(broker.root!.row.signing_public_key, 32)).toEqual(
      accountSigningPublicKey(held!),
    );
    expect(hasUnconfirmedRecoveryCode()).toBe(true);
    expect(loadAccountRootCandidate(USER_ID)).toBeNull();

    const creation = broker.requests.find(
      (r) => r.method === "POST" && r.path === "/v1/account-key",
    );
    expect(Object.keys(creation?.body as object)).toEqual([
      "key_id",
      "public_key",
      "signing_public_key",
      "recovery_seal",
      "recovery_public_key",
      "current_device_id",
      "proof",
    ]);
    expect((creation?.body as { current_device_id: string }).current_device_id).toBe(
      ensureDevice().id,
    );
    expect(creation?.idempotencyKey).toBeString();
    expect(filesHolding(home, recoveryCodeSpellings(result.recoveryCode))).toEqual([]);
  });

  test("confirming the code clears the flag on the broker and here", async () => {
    await create();
    await confirmCurrentRecoveryCode(broker.call);
    expect(broker.root?.recoveryConfirmed).toBe(true);
    expect(hasUnconfirmedRecoveryCode()).toBe(false);
    expect(loadAccountKey()).not.toBeNull();
  });

  test("an account that already publishes a key is never overwritten", async () => {
    const other = otherDeviceKey();
    broker.publishOther(other);
    expect(await create()).toEqual({ outcome: "taken" });
    expect(broker.count("POST", "/v1/account-key/challenges")).toBe(0);
    expect(broker.count("POST", "/v1/account-key")).toBe(0);
    expect(broker.root?.row.key_id).toBe(other.keyId);
    expect(loadAccountKey()).toBeNull();
    expect(loadAccountRootCandidate(USER_ID)).toBeNull();
  });

  test("a device that creates the key concurrently wins and nothing is stored here", async () => {
    const other = otherDeviceKey();
    broker.beforeWrite = () => broker.publishOther(other);
    expect(await create()).toEqual({ outcome: "taken" });
    expect(broker.root?.row.key_id).toBe(other.keyId);
    expect(loadAccountKey()).toBeNull();
    expect(loadAccountRootCandidate(USER_ID)).toBeNull();
    expect(broker.count("PUT", "/v1/account-key/recovery")).toBe(0);
  });

  test("a creation whose answer was lost is adopted with a new code, never a second key", async () => {
    broker.afterWrite = () => {
      broker.afterWrite = null;
      throw new Error("connection dropped after commit");
    };
    const result = await create();
    if (result.outcome !== "created") throw new Error("expected a created key");
    expect(broker.count("POST", "/v1/account-key")).toBe(1);
    expect(broker.count("PUT", "/v1/account-key/recovery")).toBe(1);
    expect(broker.openWithCode(result.recoveryCode).keyId).toBe(loadAccountKey()!.keyId);
    expect(filesHolding(home, recoveryCodeSpellings(result.recoveryCode))).toEqual([]);
  });

  test("a crash between publication and storage leaves only the key, adopted on the next look", async () => {
    crashAfterPublishing();
    await expect(create()).rejects.toThrow("process ended");
    expect(loadAccountKey()).toBeNull();
    const pending = JSON.parse(
      readFileSync(join(remoteHome(), "account_root_pending.json"), "utf8"),
    );
    expect(Object.keys(pending.users[USER_ID].root).sort()).toEqual([
      "account_priv_b64",
      "key_id",
      "purpose",
      "source_key_id",
    ]);

    broker.unreachable = false;
    broker.afterWrite = null;
    const row = broker.root!.row;
    const settled = await settleAccountRoot(USER_ID, { device: ensureDevice(), call: broker.call });
    expect(settled.stored).toBe(true);
    expect(settled.published?.keyId).toBe(row.key_id);
    expect(loadAccountKey()?.keyId).toBe(row.key_id);
    expect(hasUnconfirmedRecoveryCode()).toBe(true);
    expect(loadAccountRootCandidate(USER_ID)).toBeNull();

    const { recoveryCode } = await issueRecoveryCode(broker.call);
    expect(broker.openWithCode(recoveryCode).keyId).toBe(row.key_id);
    await confirmCurrentRecoveryCode(broker.call);
    expect(hasUnconfirmedRecoveryCode()).toBe(false);
    expect(filesHolding(home, recoveryCodeSpellings(recoveryCode))).toEqual([]);
  });

  test("a pending key is forgotten only when its own account publishes another key id", async () => {
    crashAfterPublishing();
    await expect(create()).rejects.toThrow("process ended");
    broker.unreachable = false;
    broker.publishOther(otherDeviceKey());
    const settled = await settleAccountRoot(USER_ID, { device: ensureDevice(), call: broker.call });
    expect(settled.stored).toBe(false);
    expect(loadAccountKey()).toBeNull();
    expect(loadAccountRootCandidate(USER_ID)).toBeNull();
  });

  test("an answer read for one account never settles or discards another account's pending key", async () => {
    crashAfterPublishing();
    await expect(create()).rejects.toThrow("process ended");
    const pending = loadAccountRootCandidate(USER_ID)!;
    // Another account is signed in; the broker publishes a different key for it.
    signIn(OTHER_USER_ID);
    const otherAccount = new AccountKeyBroker(OTHER_USER_ID);
    otherAccount.publishOther(otherDeviceKey());
    const settled = await settleAccountRoot(OTHER_USER_ID, { call: otherAccount.call });
    expect(settled.stored).toBe(false);
    signIn(USER_ID);
    expect(loadAccountRootCandidate(USER_ID)?.accountKey.keyId).toBe(pending.accountKey.keyId);
    // An answer for this account that lands after another sign-in discards nothing.
    broker.unreachable = false;
    broker.publishOther(otherDeviceKey());
    const held = broker.call;
    const lateAnswer: CortexCall = async <T>(
      method: "GET" | "POST" | "PUT",
      path: string,
      body?: unknown,
      idempotencyKey?: string,
    ): Promise<T> => {
      const answer = await held<T>(method, path, body, idempotencyKey);
      signIn(OTHER_USER_ID);
      return answer;
    };
    await expect(settleAccountRoot(USER_ID, { call: lateAnswer })).rejects.toThrow(
      "signed-in account changed",
    );
    signIn(USER_ID);
    expect(loadAccountRootCandidate(USER_ID)?.accountKey.keyId).toBe(pending.accountKey.keyId);
  });

  test("an account-bound call never sends with another account's credential", async () => {
    signIn(OTHER_USER_ID);
    const originalFetch = globalThis.fetch;
    let sent = 0;
    globalThis.fetch = Object.assign(
      async () => {
        sent += 1;
        return Response.json({ status: "success", data: { key: null }, request_id: "r" });
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      await expect(accountCortexCall(USER_ID)("GET", "/v1/account-key")).rejects.toThrow(
        "signed-in account changed",
      );
      expect(sent).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a broker answer without a key field is an error, never an account without a key", async () => {
    const empty: CortexCall = async <T>(): Promise<T> => ({}) as T;
    await expect(fetchAccountKey(empty)).rejects.toThrow("no account-key answer");
    await expect(createFirstAccountRoot({ device: ensureDevice(), call: empty })).rejects.toThrow(
      "no account-key answer",
    );
    const absent: CortexCall = async <T>(): Promise<T> => ({ key: null }) as T;
    expect(await fetchAccountKey(absent)).toBeNull();
  });

  test("an account switch during creation stores the key under neither account", async () => {
    broker.afterWrite = () => signIn(OTHER_USER_ID);
    await expect(create()).rejects.toThrow("signed-in account changed");
    expect(loadAccountKey()).toBeNull();
    signIn(USER_ID);
    expect(loadAccountKey()).toBeNull();
    // The proposal stays with the account that made it, for that account to adopt.
    expect(loadAccountRootCandidate(USER_ID)).not.toBeNull();
  });

  test("a device-scoped sign-in cannot create the account key", async () => {
    signIn(USER_ID, "device");
    await expect(create()).rejects.toThrow("full account sign-in");
    expect(broker.requests).toEqual([]);
  });
});
