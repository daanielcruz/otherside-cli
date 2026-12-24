import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountKeyBroker,
  type BrokerWrite,
  filesHolding,
  recoveryCodeSpellings,
  seedLegacyPendingFile,
} from "@/backend/app/__tests__/account-key-broker.ts";
import {
  ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT,
  confirmCurrentRecoveryCode,
  issueRecoveryCode,
  replaceCurrentAccountRoot,
  resetCurrentAccountRoot,
  settleAccountRoot,
} from "@/backend/app/account-root.ts";
import { type AccountKey, accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import {
  hasUnconfirmedRecoveryCode,
  loadAccountKey,
  saveAccountKey,
} from "@/backend/shared/account-key-store.ts";
import { loadAccountRootCandidate } from "@/backend/shared/account-root-candidate-store.ts";
import { saveAuth } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import { remoteHome } from "@/backend/shared/paths.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const USER_ID = "11111111-2222-4333-8444-555555555555";
const CURRENT_KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const PENDING_FILE = "account_root_pending.json";

function signIn(scope = "full"): void {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: USER_ID, scp: scope })).toString("base64url");
  saveAuth({
    accessToken: `${header}.${claims}.signature`,
    refreshToken: "refresh-placeholder",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
}

function currentAccountKey(): AccountKey {
  return accountKeyFromPrivate(CURRENT_KEY_ID, new Uint8Array(32).fill(7));
}

/** The first `write` fails once, before or after the broker commits it. */
function failOnce(
  hook: "beforeWrite" | "afterWrite",
  broker: AccountKeyBroker,
  write: BrokerWrite,
) {
  broker[hook] = (seen) => {
    if (seen !== write) return;
    broker[hook] = null;
    throw new Error(`connection dropped ${hook === "afterWrite" ? "after" : "before"} commit`);
  };
}

describe("CLI account-root operations", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;
  let broker: AccountKeyBroker;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "account-root-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signIn();
    broker = new AccountKeyBroker(USER_ID);
    broker.publishOther(currentAccountKey());
    saveAccountKey(currentAccountKey());
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  /** The pending file holds proposed private keys only, never a recovery secret. */
  function expectOnlyProposedKeysPending(): void {
    const file = join(remoteHome(), PENDING_FILE);
    let users: Record<string, { root?: object }> = {};
    try {
      users = JSON.parse(readFileSync(file, "utf8")).users;
    } catch {}
    for (const state of Object.values(users)) {
      expect(Object.keys(state)).toEqual(["root"]);
      expect(Object.keys(state.root ?? {}).sort()).toEqual([
        "account_priv_b64",
        "key_id",
        "purpose",
        "source_key_id",
      ]);
    }
  }

  test("replaces the root with both proofs and retries one candidate under fresh keys", async () => {
    broker.devicesRevoked = 2;
    failOnce("beforeWrite", broker, "replace_root");
    broker.beforeWrite = ((first) => (write: BrokerWrite) => {
      expectOnlyProposedKeysPending();
      first?.(write);
    })(broker.beforeWrite);
    await expect(replaceCurrentAccountRoot(broker.call)).rejects.toThrow("connection dropped");
    const pending = loadAccountRootCandidate(USER_ID);

    const result = await replaceCurrentAccountRoot(broker.call);

    const writes = broker.requests.filter(
      (r) => r.method === "PUT" && r.path === "/v1/account-key",
    );
    const challenges = broker.requests.filter((r) => r.path === "/v1/account-key/challenges");
    expect(writes).toHaveLength(2);
    expect(new Set(writes.map((r) => (r.body as { key_id: string }).key_id))).toEqual(
      new Set([pending!.accountKey.keyId]),
    );
    expect(new Set(writes.map((r) => r.idempotencyKey)).size).toBe(2);
    expect(new Set(challenges.map((r) => r.idempotencyKey)).size).toBe(2);
    expect((writes[1]?.body as { current_device_id: string }).current_device_id).toBe(
      ensureDevice().id,
    );
    expect(result.accountKey).toEqual(pending!.accountKey);
    expect(result.devicesRevoked).toBe(2);
    expect(loadAccountKey()).toEqual(pending!.accountKey);
    expect(broker.openWithCode(result.recoveryCode).keyId).toBe(result.accountKey.keyId);
    expect(hasUnconfirmedRecoveryCode()).toBe(true);
    expect(loadAccountRootCandidate(USER_ID)).toBeNull();
    expect(filesHolding(home, recoveryCodeSpellings(result.recoveryCode))).toEqual([]);
  });

  test("a committed replacement whose answer was lost is adopted with a new code", async () => {
    failOnce("afterWrite", broker, "replace_root");
    await expect(replaceCurrentAccountRoot(broker.call)).rejects.toThrow("after commit");
    const pending = loadAccountRootCandidate(USER_ID)!;

    const recovered = await replaceCurrentAccountRoot(broker.call);

    expect(broker.count("PUT", "/v1/account-key")).toBe(1);
    expect(broker.count("PUT", "/v1/account-key/recovery")).toBe(1);
    expect(recovered.accountKey).toEqual(pending.accountKey);
    expect(recovered.devicesRevoked).toBeNull();
    expect(broker.openWithCode(recovered.recoveryCode).keyId).toBe(pending.accountKey.keyId);
    expect(filesHolding(home, recoveryCodeSpellings(recovered.recoveryCode))).toEqual([]);
  });

  test("a replacement the process died after is stored flagged on the next look", async () => {
    failOnce("afterWrite", broker, "replace_root");
    await expect(replaceCurrentAccountRoot(broker.call)).rejects.toThrow("after commit");
    const pending = loadAccountRootCandidate(USER_ID)!;
    expect(loadAccountKey()?.keyId).toBe(CURRENT_KEY_ID);

    const settled = await settleAccountRoot(USER_ID, { device: ensureDevice(), call: broker.call });

    expect(settled.stored).toBe(true);
    expect(loadAccountKey()).toEqual(pending.accountKey);
    expect(hasUnconfirmedRecoveryCode()).toBe(true);
    const { recoveryCode } = await issueRecoveryCode(broker.call);
    expect(broker.openWithCode(recoveryCode).keyId).toBe(pending.accountKey.keyId);
  });

  test("a replacement that never landed stays pending for its retry", async () => {
    failOnce("beforeWrite", broker, "replace_root");
    await expect(replaceCurrentAccountRoot(broker.call)).rejects.toThrow("before commit");
    const pending = loadAccountRootCandidate(USER_ID)!;
    const settled = await settleAccountRoot(USER_ID, { device: ensureDevice(), call: broker.call });
    expect(settled.stored).toBe(false);
    expect(loadAccountRootCandidate(USER_ID)?.accountKey.keyId).toBe(pending.accountKey.keyId);
    expect(loadAccountKey()?.keyId).toBe(CURRENT_KEY_ID);
  });

  test("reset sends the proposed-root proof and the explicit data-loss acknowledgement", async () => {
    broker.devicesRevoked = 4;
    await expect(
      resetCurrentAccountRoot("RESET" as typeof ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT, broker.call),
    ).rejects.toThrow("explicit data-loss acknowledgement");
    expect(broker.requests).toEqual([]);

    const result = await resetCurrentAccountRoot(ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT, broker.call);

    const body = broker.requests.find((r) => r.path === "/v1/account-key/reset")?.body as {
      current_device_id: string;
      acknowledge_data_loss: string;
      authority_proof?: unknown;
    };
    expect(body.current_device_id).toBe(ensureDevice().id);
    expect(body.acknowledge_data_loss).toBe("ERASE_UNREADABLE_DATA");
    expect(body.authority_proof).toBeUndefined();
    expect(result.devicesRevoked).toBe(4);
    expect(loadAccountKey()).toEqual(result.accountKey);
    expect(broker.openWithCode(result.recoveryCode).keyId).toBe(result.accountKey.keyId);
    expect(filesHolding(home, recoveryCodeSpellings(result.recoveryCode))).toEqual([]);
  });

  test("a committed reset whose answer was lost is adopted without repeating it", async () => {
    failOnce("afterWrite", broker, "reset");
    await expect(
      resetCurrentAccountRoot(ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT, broker.call),
    ).rejects.toThrow("after commit");
    const pending = loadAccountRootCandidate(USER_ID)!;

    const recovered = await resetCurrentAccountRoot(
      ACCOUNT_ROOT_RESET_ACKNOWLEDGEMENT,
      broker.call,
    );

    expect(broker.count("POST", "/v1/account-key/reset")).toBe(1);
    expect(recovered.accountKey).toEqual(pending.accountKey);
    expect(recovered.devicesRevoked).toBeNull();
    expect(broker.openWithCode(recovered.recoveryCode).keyId).toBe(pending.accountKey.keyId);
  });

  test("issues and confirms a recovery code with account-key authority, nothing on disk", async () => {
    const { recoveryCode } = await issueRecoveryCode(broker.call);
    await confirmCurrentRecoveryCode(broker.call);

    const issued = broker.requests.find((r) => r.method === "PUT")?.body as {
      current_device_id: string;
      proof: { type: string };
    };
    expect(issued.current_device_id).toBe(ensureDevice().id);
    expect(issued.proof.type).toBe("account_key");
    expect(broker.root?.recoveryConfirmed).toBe(true);
    expect(broker.openWithCode(recoveryCode).keyId).toBe(CURRENT_KEY_ID);
    expect(filesHolding(home, recoveryCodeSpellings(recoveryCode))).toEqual([]);
  });

  test("a failed confirmation is retried under a fresh challenge and fresh keys", async () => {
    broker.root!.recoveryConfirmed = false;
    failOnce("beforeWrite", broker, "confirm_recovery");
    await expect(confirmCurrentRecoveryCode(broker.call)).rejects.toThrow("before commit");

    await confirmCurrentRecoveryCode(broker.call);

    const confirms = broker.requests.filter((r) => r.path === "/v1/account-key/recovery/confirm");
    const challenges = broker.requests.filter((r) => r.path === "/v1/account-key/challenges");
    expect(confirms).toHaveLength(2);
    expect(new Set(confirms.map((r) => r.idempotencyKey)).size).toBe(2);
    expect(new Set(challenges.map((r) => r.idempotencyKey)).size).toBe(2);
    expect(broker.root?.recoveryConfirmed).toBe(true);
  });

  test("a lost confirmation answer is settled by reading the copy, without another write", async () => {
    saveAccountKey(currentAccountKey(), { recoveryUnconfirmed: true });
    broker.root!.recoveryConfirmed = false;
    failOnce("afterWrite", broker, "confirm_recovery");
    await expect(confirmCurrentRecoveryCode(broker.call)).rejects.toThrow("after commit");
    expect(hasUnconfirmedRecoveryCode()).toBe(true);
    await confirmCurrentRecoveryCode(broker.call);
    expect(broker.count("POST", "/v1/account-key/recovery/confirm")).toBe(1);
    expect(hasUnconfirmedRecoveryCode()).toBe(false);
  });

  for (const [name, run] of [
    ["confirming the recovery code", () => confirmCurrentRecoveryCode(broker.call)],
    ["issuing a recovery code", () => issueRecoveryCode(broker.call)],
    ["settling a pending root", () => settleAccountRoot(USER_ID, { call: broker.call })],
  ] as const) {
    test(`${name} scrubs a recovery secret an older build left pending, keeping its root`, async () => {
      broker.root!.recoveryConfirmed = false;
      const proposed = accountKeyFromPrivate(crypto.randomUUID(), new Uint8Array(32).fill(4));
      const root = { purpose: "replace_root", sourceKeyId: CURRENT_KEY_ID, accountKey: proposed };
      const secret = seedLegacyPendingFile(join(remoteHome(), PENDING_FILE), USER_ID, root);

      await run();

      expect(filesHolding(home, [secret])).toEqual([]);
      expectOnlyProposedKeysPending();
      expect(loadAccountRootCandidate(USER_ID)?.accountKey).toEqual(proposed);
    });
  }

  test("refuses account-root mutations through device-scoped authentication", async () => {
    signIn("device");
    await expect(replaceCurrentAccountRoot(broker.call)).rejects.toThrow("full account sign-in");
    await expect(issueRecoveryCode(broker.call)).rejects.toThrow("full account sign-in");
    expect(broker.requests).toEqual([]);
  });
});
