import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginPair, type PairingCredential, pollPairingToken } from "@/backend/app/pair.ts";
import { loadPeer, savePeer } from "@/backend/app/peers.ts";
import {
  type AccountKey,
  accessMatchCode,
  accessSealSalt,
  accessTranscript,
  accountKeyFromPrivate,
  accountSigningPublicKey,
  type DeviceSeal,
  sealAccountKeyToDevice,
  verifyDeviceCertificate,
} from "@/backend/shared/account-key.ts";
import { loadAccountKey, saveAccountKey } from "@/backend/shared/account-key-store.ts";
import {
  clearRevokedAuth,
  decodeTokenResponse,
  loadAuth,
  saveAuth,
} from "@/backend/shared/auth.ts";
import { CortexApiError, type cortexFetch } from "@/backend/shared/cortex.ts";
import { type Device, ensureDevice, loadDevice } from "@/backend/shared/device.ts";
import { b64uDecode, b64uEncode } from "@/backend/shared/e2ee.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { base45Decode } from "./qr-decode.ts";

const USER_ID = "11111111-2222-4333-8444-555555555555";
const APP_DEVICE_ID = "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c";
const CLI_ENVIRONMENT_ID = "6e2a1b0c-9d8e-4765-8a4b-3c2d1e0f9a8b";
const USER_CODE = "ABCD-2345";
const ACCOUNT_KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const LINK_SECRET_OFFSET = 122;

function accessToken(sub: string, scope = "device"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub, scp: scope })).toString("base64url");
  return `${header}.${claims}.signature`;
}

function credential(): PairingCredential {
  return {
    access_token: accessToken(USER_ID),
    refresh_token: "refresh-device-placeholder",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    auth_session_id: "55555555-6666-4777-8888-999999999999",
    environment_id: CLI_ENVIRONMENT_ID,
  };
}

function pairingCode() {
  return {
    device_code: "device-code-placeholder",
    user_code: USER_CODE,
    expires_in: 900,
    interval: 5,
  };
}

function testAccountKey(): AccountKey {
  return accountKeyFromPrivate(ACCOUNT_KEY_ID, new Uint8Array(32).fill(7));
}

function publishedKeyRow(accountKey: AccountKey) {
  return {
    key: {
      key_id: accountKey.keyId,
      public_key: b64uEncode(accountKey.pub),
      signing_public_key: b64uEncode(accountSigningPublicKey(accountKey)),
      created_at: "2026-01-01T00:00:00.000Z",
    },
  };
}

function credentialWithSeal(accountKey: AccountKey, seal: DeviceSeal | null): PairingCredential {
  return {
    ...credential(),
    account_key_seal: seal,
    account_key_id: accountKey.keyId,
    account_public_key: b64uEncode(accountKey.pub),
  };
}

/** The link secret a scanning device reads from the tail of a v4 QR. */
function linkSecretOf(payload: string): Uint8Array {
  return base45Decode(payload.slice("OS4:".length)).slice(LINK_SECRET_OFFSET);
}

function pendingError(): CortexApiError {
  return new CortexApiError(
    "authorization_pending",
    "authorization_pending",
    "request-pending",
    428,
  );
}

/** A broker that runs the six-digit approval to completion; `onReveal` runs when the reveal lands. */
function sixDigitApprovalBroker(
  device: Device,
  accountKey: AccountKey,
  onReveal: () => void = () => {},
) {
  const requestId = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";
  const challenge = new Uint8Array(32).fill(5);
  let requestBody: { device_pub: string; commitment: string } | null = null;
  let reveal: Uint8Array | null = null;
  let sealed: DeviceSeal | null = null;
  const request = (async <T>(
    path: string,
    options?: { method?: string; body?: unknown },
  ): Promise<T> => {
    if (path === "/v1/auth/device/code") return pairingCode() as T;
    if (path === "/v1/pairings/token") return credential() as T;
    if (path === "/v1/account-key") return publishedKeyRow(accountKey) as T;
    if (path === "/v1/account-key/requests" && options?.method === "POST") {
      requestBody = options.body as { device_pub: string; commitment: string };
      return {
        request_id: requestId,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      } as T;
    }
    if (path === `/v1/account-key/requests/${requestId}/reveal`) {
      reveal = b64uDecode((options?.body as { reveal: string }).reveal);
      onReveal();
      const transcript = accessTranscript({
        requestId,
        devicePub: device.pub,
        accountPub: accountKey.pub,
        challenge,
        reveal,
      });
      sealed = sealAccountKeyToDevice({
        accountKey,
        recipientDeviceId: CLI_ENVIRONMENT_ID,
        recipientPub: device.pub,
        salt: accessSealSalt(transcript),
      });
      return {} as T;
    }
    if (path === `/v1/account-key/requests/${requestId}`) {
      const common = {
        request_id: requestId,
        device_id: CLI_ENVIRONMENT_ID,
        device_label: "Test CLI",
        kind: "cli",
        device_pub: requestBody?.device_pub ?? "",
        commitment: requestBody?.commitment ?? "",
        approver_device_id: APP_DEVICE_ID,
        created_at: "2026-01-01T00:00:00.000Z",
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      };
      return (
        reveal
          ? {
              ...common,
              challenge: b64uEncode(challenge),
              reveal: b64uEncode(reveal),
              sealed_key: sealed,
              status: "approved",
            }
          : {
              ...common,
              challenge: b64uEncode(challenge),
              reveal: null,
              status: "challenged",
            }
      ) as T;
    }
    if (path === "/v1/environments") return [] as T;
    if (path === `/v1/environments/${CLI_ENVIRONMENT_ID}/certificate`) return {} as T;
    throw new Error(`unexpected path ${path}`);
  }) as typeof cortexFetch;
  return { request, requestId, challenge, reveal: () => reveal };
}

describe("device-approved pair flow", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pair-test-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
  });

  afterEach(() => {
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("always emits OS4 regardless of OTHERSIDE_REMOTE_ACCOUNT_QR", async () => {
    const device = ensureDevice();
    const request = (async <T>(path: string): Promise<T> => {
      if (path === "/v1/auth/device/code") return pairingCode() as T;
      throw pendingError();
    }) as typeof cortexFetch;
    const original = process.env.OTHERSIDE_REMOTE_ACCOUNT_QR;
    try {
      for (const value of [undefined, "0", "1"]) {
        if (value === undefined) delete process.env.OTHERSIDE_REMOTE_ACCOUNT_QR;
        else process.env.OTHERSIDE_REMOTE_ACCOUNT_QR = value;
        const handle = await beginPair(device, { request });
        handle.cancel();
        await expect(handle.awaiting).rejects.toThrow("Linking cancelled");
        expect(handle.payload.startsWith("OS4:")).toBe(true);
      }
    } finally {
      if (original === undefined) delete process.env.OTHERSIDE_REMOTE_ACCOUNT_QR;
      else process.env.OTHERSIDE_REMOTE_ACCOUNT_QR = original;
    }
  });

  test("asks again at the interval the broker gave while approval is pending", async () => {
    let requests = 0;
    const waits: number[] = [];
    const approvedCredential = credential();
    const request = (async <T>(): Promise<T> => {
      requests += 1;
      if (requests < 3) throw pendingError();
      return approvedCredential as T;
    }) as typeof cortexFetch;

    const result = await pollPairingToken({
      deviceCode: "device-code-placeholder",
      expiresAt: 60_000,
      intervalMs: 1_000,
      signal: new AbortController().signal,
      now: () => 0,
      request,
      wait: async (milliseconds) => {
        waits.push(milliseconds);
      },
    });

    expect(result).toEqual(approvedCredential);
    expect(waits).toEqual([1_000, 1_000]);
  });

  test("maps an expired grant to a clear message", async () => {
    const request = (async () => {
      throw new CortexApiError("not_found", "expired_token", "request-expired", 404);
    }) as typeof cortexFetch;

    await expect(
      pollPairingToken({
        deviceCode: "device-code-placeholder",
        expiresAt: 60_000,
        intervalMs: 1_000,
        signal: new AbortController().signal,
        now: () => 0,
        request,
      }),
    ).rejects.toThrow("Link code expired");
  });

  test("maps a consumed grant to a clear message", async () => {
    const request = (async () => {
      throw new CortexApiError("conflict", "already_consumed", "request-consumed", 409);
    }) as typeof cortexFetch;

    await expect(
      pollPairingToken({
        deviceCode: "device-code-placeholder",
        expiresAt: 60_000,
        intervalMs: 1_000,
        signal: new AbortController().signal,
        now: () => 0,
        request,
      }),
    ).rejects.toThrow("Link code was already used");
  });

  test("links to the account when the approval opens under the link secret", async () => {
    const device = ensureDevice();
    const accountKey = testAccountKey();
    const calls: Array<{ path: string; method: string | undefined; body: unknown }> = [];
    let linkSeal: DeviceSeal | null = null;
    const request = (async <T>(
      path: string,
      options?: { method?: string; body?: unknown },
    ): Promise<T> => {
      calls.push({ path, method: options?.method, body: options?.body });
      if (path === "/v1/auth/device/code") return pairingCode() as T;
      if (path === "/v1/pairings/token") {
        // The approval lands only after the QR was read, as on a real device.
        if (!linkSeal) throw pendingError();
        return credentialWithSeal(accountKey, linkSeal) as T;
      }
      if (path === "/v1/account-key") return publishedKeyRow(accountKey) as T;
      if (path === "/v1/environments") return [] as T;
      if (path === `/v1/environments/${CLI_ENVIRONMENT_ID}/certificate`) return {} as T;
      throw new Error(`unexpected path ${path}`);
    }) as typeof cortexFetch;

    const handle = await beginPair(device, {
      request,
      wait: () => new Promise((resolve) => setTimeout(resolve, 1)),
    });
    expect(handle.payload.startsWith("OS4:")).toBe(true);
    linkSeal = sealAccountKeyToDevice({
      accountKey,
      recipientDeviceId: device.id,
      recipientPub: device.pub,
      salt: linkSecretOf(handle.payload),
    });

    await expect(handle.awaiting).resolves.toEqual({
      userId: USER_ID,
      environmentId: CLI_ENVIRONMENT_ID,
    });
    expect(handle.userCode).toBe(USER_CODE);
    expect(calls.slice(0, 2)).toMatchObject([
      { path: "/v1/auth/device/code", body: { purpose: "pairing" } },
      { path: "/v1/pairings/token", body: { device_code: "device-code-placeholder" } },
    ]);
    expect(loadAuth()).toMatchObject({
      accessToken: credential().access_token,
      refreshToken: "refresh-device-placeholder",
    });
    expect(loadDevice()).toMatchObject({
      id: CLI_ENVIRONMENT_ID,
      pub: device.pub,
      priv: device.priv,
    });
    expect(await handle.accessRequested).toBe(false);
    expect(loadAccountKey()).toEqual(accountKey);
    const certificate = calls.find((call) => call.method === "PUT")?.body as {
      device_pub: string;
      certificate: string;
      key_id: string;
    };
    expect(certificate.key_id).toBe(ACCOUNT_KEY_ID);
    expect(
      verifyDeviceCertificate({
        accountKey,
        deviceId: CLI_ENVIRONMENT_ID,
        devicePub: device.pub,
        kind: "cli",
        certificate: certificate.certificate,
      }),
    ).toBe(true);
  });

  test("refuses a seal made without the link secret and revokes the credential", async () => {
    const device = ensureDevice();
    const accountKey = testAccountKey();
    const forged = sealAccountKeyToDevice({
      accountKey,
      recipientDeviceId: device.id,
      recipientPub: device.pub,
      salt: new Uint8Array(32).fill(9),
    });
    const revoked: string[] = [];
    const request = (async <T>(path: string, options?: { token?: string }): Promise<T> => {
      if (path === "/v1/auth/device/code") return pairingCode() as T;
      if (path === "/v1/pairings/token") return credentialWithSeal(accountKey, forged) as T;
      if (path === "/v1/account-key") return publishedKeyRow(accountKey) as T;
      if (path === "/v1/auth/device/revoke") {
        revoked.push(options?.token ?? "");
        return {} as T;
      }
      throw new Error(`unexpected path ${path}`);
    }) as typeof cortexFetch;

    const handle = await beginPair(device, { request });
    await expect(handle.awaiting).rejects.toThrow("possible MITM");
    expect(loadAuth()).toBeNull();
    expect(loadAccountKey()).toBeNull();
    expect(revoked).toEqual([credential().access_token]);
  });

  test("falls back to six-digit account approval when the approval carries no account key", async () => {
    const device = ensureDevice();
    const accountKey = testAccountKey();
    const broker = sixDigitApprovalBroker(device, accountKey);
    const { request, requestId, challenge } = broker;

    const handle = await beginPair(device, { request, wait: async () => {} });
    const result = await handle.awaiting;
    const code = await handle.matchCode;

    expect(await handle.accessRequested).toBe(true);
    expect(result).toEqual({
      userId: USER_ID,
      environmentId: CLI_ENVIRONMENT_ID,
    });
    expect(code).toMatch(/^\d{6}$/);
    expect(code).toBe(
      accessMatchCode(
        accessTranscript({
          requestId,
          devicePub: device.pub,
          accountPub: accountKey.pub,
          challenge,
          reveal: broker.reveal()!,
        }),
      ),
    );
    expect(loadAccountKey()).toEqual(accountKey);
  });

  test("refuses a link seal whose key is not the account's published key", async () => {
    const device = ensureDevice();
    const accountKey = testAccountKey();
    const published = accountKeyFromPrivate(ACCOUNT_KEY_ID, new Uint8Array(32).fill(8));
    let linkSeal: DeviceSeal | null = null;
    const revoked: string[] = [];
    const request = (async <T>(path: string, options?: { token?: string }): Promise<T> => {
      if (path === "/v1/auth/device/code") return pairingCode() as T;
      if (path === "/v1/pairings/token") {
        if (!linkSeal) throw pendingError();
        return credentialWithSeal(accountKey, linkSeal) as T;
      }
      if (path === "/v1/account-key") return publishedKeyRow(published) as T;
      if (path === "/v1/auth/device/revoke") {
        revoked.push(options?.token ?? "");
        return {} as T;
      }
      throw new Error(`unexpected path ${path}`);
    }) as typeof cortexFetch;

    const handle = await beginPair(device, {
      request,
      wait: () => new Promise((resolve) => setTimeout(resolve, 1)),
    });
    linkSeal = sealAccountKeyToDevice({
      accountKey,
      recipientDeviceId: device.id,
      recipientPub: device.pub,
      salt: linkSecretOf(handle.payload),
    });

    await expect(handle.awaiting).rejects.toThrow("not the account's published key");
    expect(loadAccountKey()).toBeNull();
    expect(loadAuth()).toBeNull();
    expect(revoked).toEqual([credential().access_token]);
  });

  for (const flow of ["account QR", "device code"] as const) {
    for (const binding of ["credential", "key", "peer"] as const) {
      test(`refuses another account's ${flow} approval when bound by ${binding}`, async () => {
        const ownerId = "99999999-8888-4777-8666-555555555555";
        const ownerToken = `header.${Buffer.from(JSON.stringify({ sub: ownerId, email: "owner@example.test" })).toString("base64url")}.signature`;
        const ownerAuth = decodeTokenResponse({
          access_token: ownerToken,
          refresh_token: "owner-refresh",
        });
        saveAuth(ownerAuth);
        const device = ensureDevice();
        if (binding === "key") saveAccountKey(testAccountKey());
        if (binding === "peer")
          savePeer({
            deviceId: APP_DEVICE_ID,
            userId: ownerId,
            label: "Owner phone",
            kind: "app",
            pub: new Uint8Array(32),
            verifiedAt: new Date().toISOString(),
          });
        if (binding !== "credential") clearRevokedAuth();
        const beforeAuth = loadAuth();
        const approval = sixDigitApprovalBroker(device, testAccountKey());
        const revoked: string[] = [];
        let seal: DeviceSeal | null = null;
        const request = (async <T>(
          path: string,
          options?: { token?: string; method?: string; body?: unknown },
        ): Promise<T> => {
          if (path === "/v1/auth/device/revoke") {
            revoked.push(options?.token ?? "");
            return {} as T;
          }
          if (path === "/v1/pairings/token" && flow === "account QR") {
            if (!seal) throw pendingError();
            return credentialWithSeal(testAccountKey(), seal) as T;
          }
          return approval.request<T>(path, options);
        }) as typeof cortexFetch;
        const handle = await beginPair(device, {
          request,
          wait: () => new Promise((resolve) => setTimeout(resolve, 1)),
        });
        if (flow === "account QR")
          seal = sealAccountKeyToDevice({
            accountKey: testAccountKey(),
            recipientDeviceId: device.id,
            recipientPub: device.pub,
            salt: linkSecretOf(handle.payload),
          });
        await expect(handle.awaiting).rejects.toThrow(
          "This CLI belongs to owner@example.test. Sign out of this machine first to use another account.",
        );
        expect(loadAuth()).toEqual(beforeAuth);
        expect(revoked).toEqual([credential().access_token]);
        if (binding === "peer") expect(loadPeer(APP_DEVICE_ID)?.userId).toBe(ownerId);
        saveAuth(ownerAuth);
        if (binding === "key") expect(loadAccountKey()).toEqual(testAccountKey());
        expect(ensureDevice()).toEqual(device);
      });
    }
  }

  test("allows the same account to link again", async () => {
    saveAuth(decodeTokenResponse(credential()));
    saveAccountKey(testAccountKey());
    const device = ensureDevice();
    const { request } = sixDigitApprovalBroker(device, testAccountKey());
    const handle = await beginPair(device, { request });
    await expect(handle.awaiting).resolves.toMatchObject({ userId: USER_ID });
    expect(loadAccountKey()).toEqual(testAccountKey());
  });

  test("stores nothing when another account signs in while the six-digit approval runs", async () => {
    const device = ensureDevice();
    const accountKey = testAccountKey();
    const otherUserId = "99999999-8888-4777-8666-555555555555";
    const otherAuth = decodeTokenResponse({
      access_token: accessToken(otherUserId, "full"),
      refresh_token: "refresh-other-placeholder",
      expires_in: 3600,
    });
    const broker = sixDigitApprovalBroker(device, accountKey, () => saveAuth(otherAuth));
    const request = (async <T>(path: string, options?: { method?: string; body?: unknown }) => {
      if (path === "/v1/auth/device/revoke") return {} as T;
      return broker.request<T>(path, options);
    }) as typeof cortexFetch;

    const handle = await beginPair(device, { request, wait: async () => {} });

    await expect(handle.awaiting).rejects.toThrow("signed-in account changed");
    expect(loadAccountKey()).toBeNull();
    expect(loadAuth()?.accessToken).toBe(otherAuth.accessToken);
  });
});
