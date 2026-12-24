import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  requestAccountKeyApproval,
  restoreAccountKeyWithRecoveryCode,
} from "@/backend/app/account-admission.ts";
import {
  type AccountKey,
  accessSealSalt,
  accessTranscript,
  accountKeyFromPrivate,
  accountSigningPublicKey,
  formatRecoveryCode,
  sealAccountKeyToDevice,
  sealAccountKeyToSecret,
} from "@/backend/shared/account-key.ts";
import type { AccessRequestRow, CortexCall } from "@/backend/shared/account-key-api.ts";
import { loadAccountKey } from "@/backend/shared/account-key-store.ts";
import { saveAuth } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import { b64uDecode, b64uEncode } from "@/backend/shared/e2ee.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const USER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER_ID = "99999999-2222-4333-8444-555555555555";
const REQUEST_ID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const OTHER_KEY_ID = "6a7b8c90-1234-4def-8abc-1234567890ab";
const SECRET = new Uint8Array(15).fill(9);
const OTHER_SECRET = new Uint8Array(15).fill(4);

function signIn(scope: "full" | "device" = "full", userId = USER_ID): void {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: userId, scp: scope })).toString("base64url");
  saveAuth({
    accessToken: `${header}.${claims}.signature`,
    refreshToken: "refresh-placeholder",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
}

function accountKey(keyId = KEY_ID, byte = 7): AccountKey {
  return accountKeyFromPrivate(keyId, new Uint8Array(32).fill(byte));
}

function accountRow(key: AccountKey, signingKey: AccountKey = key) {
  return {
    key_id: key.keyId,
    public_key: b64uEncode(key.pub),
    signing_public_key: b64uEncode(accountSigningPublicKey(signingKey)),
    created_at: new Date().toISOString(),
  };
}

/**
 * A broker that publishes `published` and keeps the recovery copy of `sealed`;
 * `onRecoveryRead` runs while the copy is being fetched.
 */
function broker(
  published: unknown,
  sealed: AccountKey,
  paths: string[],
  onRecoveryRead?: () => void,
): CortexCall {
  const recoverySeal = sealAccountKeyToSecret({
    accountKey: sealed,
    secret: SECRET,
    purpose: "recovery",
  });
  return async <T>(method: string, path: string): Promise<T> => {
    paths.push(`${method} ${path}`);
    if (method === "GET" && path === "/v1/account-key") return { key: published } as T;
    if (method === "GET" && path === "/v1/account-key/recovery") {
      onRecoveryRead?.();
      return {
        key_id: sealed.keyId,
        public_key: b64uEncode(sealed.pub),
        recovery_seal: recoverySeal,
        recovery_confirmed: true,
      } as T;
    }
    if (method === "GET" && path === "/v1/environments") return [] as T;
    if (method === "PUT" && path.endsWith("/certificate")) return {} as T;
    throw new Error(`unexpected ${method} ${path}`);
  };
}

describe("restoring the account key with the recovery code", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "account-admission-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signIn();
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("stores the published key and certifies this CLI under it", async () => {
    const key = accountKey();
    const paths: string[] = [];
    await restoreAccountKeyWithRecoveryCode({
      code: formatRecoveryCode(SECRET).toLowerCase(),
      device: ensureDevice(),
      call: broker(accountRow(key), key, paths),
    });
    expect(loadAccountKey()).toEqual(key);
    expect(paths.some((path) => path.endsWith("/certificate"))).toBe(true);
  });

  test("a wrong code stores nothing", async () => {
    const key = accountKey();
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(OTHER_SECRET),
        device: ensureDevice(),
        call: broker(accountRow(key), key, []),
      }),
    ).rejects.toThrow("does not open");
    expect(loadAccountKey()).toBeNull();
  });

  test("a malformed code is refused before the broker is asked", async () => {
    const paths: string[] = [];
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: "ABCD-1234",
        device: ensureDevice(),
        call: broker(accountRow(accountKey()), accountKey(), paths),
      }),
    ).rejects.toThrow("recovery code must have");
    expect(paths).toHaveLength(0);
    expect(loadAccountKey()).toBeNull();
  });

  test("a recovery copy of a key the account does not publish stores nothing", async () => {
    const published = accountKey(OTHER_KEY_ID, 3);
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(SECRET),
        device: ensureDevice(),
        call: broker(accountRow(published), accountKey(), []),
      }),
    ).rejects.toThrow("did not check out");
    expect(loadAccountKey()).toBeNull();
  });

  test("a published signing key that does not match the opened key stores nothing", async () => {
    const key = accountKey();
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(SECRET),
        device: ensureDevice(),
        call: broker(accountRow(key, accountKey(KEY_ID, 5)), key, []),
      }),
    ).rejects.toThrow("did not check out");
    expect(loadAccountKey()).toBeNull();
  });

  test("a device-scope credential cannot use the recovery code", async () => {
    signIn("device");
    const paths: string[] = [];
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(SECRET),
        device: ensureDevice(),
        call: broker(accountRow(accountKey()), accountKey(), paths),
      }),
    ).rejects.toThrow("full account sign-in");
    expect(paths).toHaveLength(0);
    expect(loadAccountKey()).toBeNull();
  });
  test("a published key with the same id but another public key stores nothing", async () => {
    const key = accountKey();
    const published = accountKey(KEY_ID, 8);
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(SECRET),
        device: ensureDevice(),
        call: broker(accountRow(published), key, []),
      }),
    ).rejects.toThrow("did not check out");
    expect(loadAccountKey()).toBeNull();
  });

  test("an account switched while the copy is fetched stores nothing under either account", async () => {
    const key = accountKey();
    const switchAccount = () => signIn("full", OTHER_USER_ID);
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(SECRET),
        device: ensureDevice(),
        call: broker(accountRow(key), key, [], switchAccount),
      }),
    ).rejects.toThrow("signed-in account changed");
    expect(loadAccountKey()).toBeNull();
    signIn();
    expect(loadAccountKey()).toBeNull();
  });

  test("a restore abandoned while the copy is fetched stores nothing", async () => {
    const key = accountKey();
    const abandon = new AbortController();
    await expect(
      restoreAccountKeyWithRecoveryCode({
        code: formatRecoveryCode(SECRET),
        device: ensureDevice(),
        call: broker(accountRow(key), key, [], () => abandon.abort()),
        signal: abandon.signal,
      }),
    ).rejects.toThrow("cancelled");
    expect(loadAccountKey()).toBeNull();
  });

  test("an invalid character is refused without echoing the code", async () => {
    const code = "ZZZZ-UUUU-!!!!-PRIVATEX";
    const error = await restoreAccountKeyWithRecoveryCode({
      code,
      device: ensureDevice(),
      call: broker(null, accountKey(), []),
    }).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("PRIVATE");
  });
});

/**
 * A broker relaying this CLI's access request to a device that holds `sealed`
 * and approves at once. `onApprove` runs just before the approval is visible.
 */
function approvingBroker(published: AccountKey, sealed: AccountKey, onApprove?: () => void) {
  const challenge = new Uint8Array(32).fill(5);
  let row: AccessRequestRow | null = null;
  const call = (async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    if (method === "GET" && path === "/v1/account-key") return { key: accountRow(published) } as T;
    if (method === "POST" && path === "/v1/account-key/requests") {
      const created = body as { device_id: string; device_pub: string; commitment: string };
      row = {
        request_id: REQUEST_ID,
        device_id: created.device_id,
        device_label: "test-cli",
        kind: "cli",
        device_pub: created.device_pub,
        commitment: created.commitment,
        challenge: b64uEncode(challenge),
        approver_device_id: null,
        reveal: null,
        status: "challenged",
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      };
      return { request_id: REQUEST_ID, expires_at: row.expires_at } as T;
    }
    if (method === "GET" && path === `/v1/account-key/requests/${REQUEST_ID}`) return row as T;
    if (method === "POST" && path.endsWith("/reveal") && row) {
      const reveal = b64uDecode((body as { reveal: string }).reveal);
      const devicePub = b64uDecode(row.device_pub);
      const transcript = accessTranscript({
        requestId: REQUEST_ID,
        devicePub,
        accountPub: sealed.pub,
        challenge,
        reveal,
      });
      onApprove?.();
      row = {
        ...row,
        status: "approved",
        sealed_key: sealAccountKeyToDevice({
          accountKey: sealed,
          recipientDeviceId: row.device_id,
          recipientPub: devicePub,
          salt: accessSealSalt(transcript),
        }),
      } as AccessRequestRow;
      return {} as T;
    }
    if (method === "GET" && path === "/v1/environments") return [] as T;
    if (method === "PUT" && path.endsWith("/certificate")) return {} as T;
    throw new Error(`unexpected ${method} ${path}`);
  }) as CortexCall;
  return call;
}

describe("linking a signed-in CLI by device approval", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "account-link-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signIn();
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("stores the approved key for the account that asked", async () => {
    const key = accountKey();
    const handle = requestAccountKeyApproval({
      device: ensureDevice(),
      onProgress: () => {},
      call: approvingBroker(key, key),
    });
    await handle.result;
    expect(loadAccountKey()).toEqual(key);
  });

  test("an account switched before the approval lands stores nothing", async () => {
    const key = accountKey();
    const handle = requestAccountKeyApproval({
      device: ensureDevice(),
      onProgress: () => {},
      call: approvingBroker(key, key, () => signIn("full", OTHER_USER_ID)),
    });
    await expect(handle.result).rejects.toThrow("signed-in account changed");
    expect(loadAccountKey()).toBeNull();
    signIn();
    expect(loadAccountKey()).toBeNull();
  });
});
