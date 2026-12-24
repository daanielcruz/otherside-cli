import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptOfferedAccountKey } from "@/backend/app/account-key-offer.ts";
import {
  handleAccountTrustBroadcast,
  retryAccountTrustRevocation,
  revokeCurrentAccountTrust,
} from "@/backend/app/account-trust-revocation.ts";
import {
  listPeers,
  registerDeviceEnvironment,
  savePeer,
  signOutRemote,
} from "@/backend/app/peers.ts";
import { remoteRecipients } from "@/backend/app/remote-audience.ts";
import { buildEncryptedEnvBroadcast } from "@/backend/app/session/sync/rails/broadcast.ts";
import { openEnvBroadcast } from "@/backend/app/session/sync/rails/env-inbound.ts";
import {
  type AccountKey,
  accountKeyFromPrivate,
  accountSigningPublicKey,
  certifyDevice,
} from "@/backend/shared/account-key.ts";
import type { CortexCall, EnvironmentRow } from "@/backend/shared/account-key-api.ts";
import {
  clearAccountKey,
  loadAccountKey,
  loadAccountTrustRevocationNotice,
  saveAccountKey,
} from "@/backend/shared/account-key-store.ts";
import {
  clearAccountRootCandidate,
  loadOrCreateAccountRootCandidate,
} from "@/backend/shared/account-root-candidate-store.ts";
import { assertAccountSignIn } from "@/backend/shared/account-sign-in.ts";
import { _resetRegisterEnvironmentDedupeForTests } from "@/backend/shared/api.ts";
import { clearRevokedAuth, currentUserId, loadAuth, saveAuth } from "@/backend/shared/auth.ts";
import { createCertifiedDirectory } from "@/backend/shared/certified-devices.ts";
import { CortexApiError, cortexFetch } from "@/backend/shared/cortex.ts";
import { ensureDevice, loadDevice } from "@/backend/shared/device.ts";
import type { DeviceKind } from "@/backend/shared/device-kind.ts";
import { b64uEncode, generateDeviceKeyPair } from "@/backend/shared/e2ee.ts";
import { accountKeyPath, authPath, remoteHome } from "@/backend/shared/paths.ts";
import { bindSessionOwner, ensureSessionKey } from "@/backend/shared/session-crypto.ts";
import { subscribeRemoteInvalidated } from "@/kernel/channels/remote-sync.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  ERASED_TRUST,
  type LocalTrust,
  localTrust,
  signInTestAccount,
  TEST_USER_ID,
} from "../../shared/__tests__/local-trust.ts";

const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const APP_ID = "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c";
const PROJECT_ROOT = join(import.meta.dir, "../../../..");
const WRITER_FIXTURE = join(import.meta.dir, "account-key-writer.fixture.ts");
const WRITER_START_TIMEOUT_MS = 10_000;
const WRITER_TEST_TIMEOUT_MS = 20_000;
const NEWER_USER_ID = "66666666-7777-4888-9999-000000000000";
const CREDENTIAL_SWAP_DELAY_MS = 500;
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function pendingErasurePath(): string {
  return join(remoteHome(), "pending_trust_erasure.json");
}

function sessionKeyFile(sessionId: string): string {
  return join(remoteHome(), "session_keys", `${sessionId}.json`);
}

/** Creates a session key bound to the signed-in account, as remote sync does. */
function boundSessionKey(userId: string): string {
  const sessionId = crypto.randomUUID();
  bindSessionOwner(sessionId, userId);
  ensureSessionKey(sessionId);
  return sessionId;
}

function accountKey(fill = 7): AccountKey {
  return accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(fill));
}

function environmentRow(args: {
  id: string;
  kind: DeviceKind;
  pub: Uint8Array;
  certificate: string | null;
  keyId?: string;
}): EnvironmentRow {
  return {
    id: args.id,
    kind: args.kind,
    device_label: "Test phone",
    device_pub: b64uEncode(args.pub),
    certificate: args.certificate,
    certificate_key_id: args.keyId ?? KEY_ID,
  };
}

/** A broker that serves one environment list and records every write. */
function broker(rows: EnvironmentRow[], published: AccountKey | null = null) {
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const call = (async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    if (method === "GET" && path === "/v1/environments") return rows as T;
    if (method === "GET" && path === "/v1/account-key") {
      return {
        key: published
          ? {
              key_id: published.keyId,
              public_key: b64uEncode(published.pub),
              signing_public_key: b64uEncode(accountSigningPublicKey(published)),
              created_at: "",
            }
          : null,
      } as T;
    }
    writes.push({ method, path, body });
    return {} as T;
  }) as CortexCall;
  return { call, writes };
}

function appBroadcast(args: {
  sender: { id: string; priv: Uint8Array };
  recipient: { deviceId: string; pub: Uint8Array };
  plaintext: object;
}) {
  return buildEncryptedEnvBroadcast("presence", ENC.encode(JSON.stringify(args.plaintext)), {
    recipients: [args.recipient],
    senderPriv: args.sender.priv,
    senderDeviceId: args.sender.id,
    salt: crypto.getRandomValues(new Uint8Array(32)),
  }).payload;
}

describe("account trust on the CLI", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedConfigDir: string | undefined;
  let savedRemoteHome: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    savedRemoteHome = process.env.OTHERSIDE_REMOTE_HOME;
    home = mkdtempSync(join(tmpdir(), "account-trust-"));
    process.env.HOME = home;
    process.env.OTHERSIDE_CONFIG_DIR = home;
    delete process.env.OTHERSIDE_REMOTE_HOME;
    _resetRegisterEnvironmentDedupeForTests();
    signInTestAccount();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedRemoteHome === undefined) delete process.env.OTHERSIDE_REMOTE_HOME;
    else process.env.OTHERSIDE_REMOTE_HOME = savedRemoteHome;
    removeScratch(home);
  });

  test("keeps the account key per account in an owner-only file", () => {
    saveAccountKey(accountKey());
    expect(loadAccountKey()).toEqual(accountKey());
    if (process.platform !== "win32") expect(statSync(accountKeyPath()).mode & 0o777).toBe(0o600);
    clearAccountKey();
    expect(loadAccountKey()).toBeNull();
  });

  test("wraps to the account key id beside each pinned device", () => {
    const app = generateDeviceKeyPair();
    savePeer({
      deviceId: APP_ID,
      userId: TEST_USER_ID,
      label: "Test phone",
      kind: "app",
      pub: app.pub,
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });
    saveAccountKey(accountKey());
    expect(remoteRecipients().map((recipient) => recipient.deviceId)).toEqual([APP_ID, KEY_ID]);
  });

  test("opens an account broadcast only from a device the account key certified", async () => {
    const device = ensureDevice();
    const key = accountKey();
    saveAccountKey(key);
    const app = generateDeviceKeyPair();
    const certificate = certifyDevice({
      accountKey: key,
      deviceId: APP_ID,
      devicePub: app.pub,
      kind: "app",
    });
    const raw = appBroadcast({
      sender: { id: APP_ID, priv: app.priv },
      recipient: { deviceId: KEY_ID, pub: key.pub },
      plaintext: { kind: "app", online: true },
    });

    const certified = broker([
      environmentRow({ id: APP_ID, kind: "app", pub: app.pub, certificate }),
    ]);
    const opened = await openEnvBroadcast(raw, {
      device,
      accountKey: key,
      directory: createCertifiedDirectory({ call: certified.call }),
    });
    expect(opened?.trust).toBe("account");
    expect(opened?.senderKind).toBe("app");
    expect(JSON.parse(DEC.decode(opened?.plaintext))).toEqual({ kind: "app", online: true });

    const uncertified = broker([
      environmentRow({ id: APP_ID, kind: "app", pub: app.pub, certificate: null }),
    ]);
    expect(
      await openEnvBroadcast(raw, {
        device,
        accountKey: key,
        directory: createCertifiedDirectory({ call: uncertified.call }),
      }),
    ).toBeNull();
  });

  test("rejects a sender key the broker swapped in, even with a certificate for another key", async () => {
    const device = ensureDevice();
    const key = accountKey();
    const app = generateDeviceKeyPair();
    const attacker = generateDeviceKeyPair();
    const genuine = certifyDevice({
      accountKey: key,
      deviceId: APP_ID,
      devicePub: app.pub,
      kind: "app",
    });
    const raw = appBroadcast({
      sender: { id: APP_ID, priv: attacker.priv },
      recipient: { deviceId: KEY_ID, pub: key.pub },
      plaintext: { kind: "app", online: true },
    });
    const swapped = broker([
      environmentRow({ id: APP_ID, kind: "app", pub: attacker.pub, certificate: genuine }),
    ]);
    expect(
      await openEnvBroadcast(raw, {
        device,
        accountKey: key,
        directory: createCertifiedDirectory({ call: swapped.call }),
      }),
    ).toBeNull();

    const otherAccount = certifyDevice({
      accountKey: accountKey(8),
      deviceId: APP_ID,
      devicePub: attacker.pub,
      kind: "app",
    });
    const foreign = broker([
      environmentRow({ id: APP_ID, kind: "app", pub: attacker.pub, certificate: otherAccount }),
    ]);
    expect(
      await openEnvBroadcast(raw, {
        device,
        accountKey: key,
        directory: createCertifiedDirectory({ call: foreign.call }),
      }),
    ).toBeNull();
  });

  test("revalidates a cached device certificate when a re-certified key arrives under the same device id", async () => {
    const device = ensureDevice();
    const key = accountKey();
    saveAccountKey(key);
    const oldApp = generateDeviceKeyPair();
    const newApp = generateDeviceKeyPair();
    let rows: EnvironmentRow[] = [
      environmentRow({
        id: APP_ID,
        kind: "app",
        pub: oldApp.pub,
        certificate: certifyDevice({
          accountKey: key,
          deviceId: APP_ID,
          devicePub: oldApp.pub,
          kind: "app",
        }),
      }),
    ];
    let clock = 1_000_000;
    const directory = createCertifiedDirectory({
      call: (async <T>(method: string, path: string): Promise<T> => {
        if (method === "GET" && path === "/v1/environments") return rows as T;
        return {} as T;
      }) as CortexCall,
      now: () => clock,
    });

    // Warm the cache with the old key.
    expect((await directory.lookup(key, APP_ID))?.pub).toEqual(oldApp.pub);

    // Device rotates / re-links under the same device id with a new certified key.
    rows = [
      environmentRow({
        id: APP_ID,
        kind: "app",
        pub: newApp.pub,
        certificate: certifyDevice({
          accountKey: key,
          deviceId: APP_ID,
          devicePub: newApp.pub,
          kind: "app",
        }),
      }),
    ];
    const rotated = appBroadcast({
      sender: { id: APP_ID, priv: newApp.priv },
      recipient: { deviceId: KEY_ID, pub: key.pub },
      plaintext: { kind: "app", online: true },
    });

    // Inside the refresh floor, revalidate() skips the refetch so the stale key fails.
    expect(await openEnvBroadcast(rotated, { device, accountKey: key, directory })).toBeNull();

    // Past the refresh floor, revalidate() refetches and opens the broadcast with the new key.
    clock += 15_000;
    const opened = await openEnvBroadcast(rotated, { device, accountKey: key, directory });
    expect(opened?.trust).toBe("account");
    expect(opened?.senderDeviceId).toBe(APP_ID);
    expect(JSON.parse(DEC.decode(opened?.plaintext))).toEqual({ kind: "app", online: true });
  });

  test("opens a pinned device's broadcast and ignores one claiming to come from this CLI", async () => {
    const device = ensureDevice();
    const app = generateDeviceKeyPair();
    savePeer({
      deviceId: APP_ID,
      userId: TEST_USER_ID,
      label: "Test phone",
      kind: "app",
      pub: app.pub,
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });
    const ctx = {
      device,
      accountKey: null,
      directory: createCertifiedDirectory({ call: broker([]).call }),
    };
    const pinned = appBroadcast({
      sender: { id: APP_ID, priv: app.priv },
      recipient: { deviceId: device.id, pub: device.pub },
      plaintext: { kind: "app", online: true },
    });
    expect((await openEnvBroadcast(pinned, ctx))?.trust).toBe("peer");

    const echoed = appBroadcast({
      sender: { id: device.id, priv: device.priv },
      recipient: { deviceId: device.id, pub: device.pub },
      plaintext: { kind: "app", online: true },
    });
    expect(await openEnvBroadcast(echoed, ctx)).toBeNull();
  });

  test("adopts an offered account key only from a pinned app, matching the published key", async () => {
    const device = ensureDevice();
    const key = accountKey();
    const offer = {
      plaintext: ENC.encode(
        JSON.stringify({
          key_id: KEY_ID,
          account_priv: b64uEncode(key.priv),
          account_pub: b64uEncode(key.pub),
        }),
      ),
      senderDeviceId: APP_ID,
    };

    const published = broker([], key);
    const fromUnpinned = { ...offer, senderKind: "app" as const, trust: "account" as const };
    expect(
      await adoptOfferedAccountKey({ opened: fromUnpinned, device, call: published.call }),
    ).toBe(false);
    const fromCli = { ...offer, senderKind: "cli" as const, trust: "peer" as const };
    expect(await adoptOfferedAccountKey({ opened: fromCli, device, call: published.call })).toBe(
      false,
    );
    const pinnedApp = { ...offer, senderKind: "app" as const, trust: "peer" as const };
    const otherPublished = broker([], accountKey(8));
    expect(
      await adoptOfferedAccountKey({ opened: pinnedApp, device, call: otherPublished.call }),
    ).toBe(false);
    expect(loadAccountKey()).toBeNull();

    expect(await adoptOfferedAccountKey({ opened: pinnedApp, device, call: published.call })).toBe(
      true,
    );
    expect(loadAccountKey()).toEqual(key);
    expect(published.writes.map((write) => `${write.method} ${write.path}`)).toEqual([
      `PUT /v1/environments/${device.id}/certificate`,
    ]);
  });

  test("an account switch while an offered key is checked stores no key for the new account", async () => {
    const key = accountKey();
    const device = ensureDevice();
    const published = broker([], key);
    const opened = {
      plaintext: ENC.encode(
        JSON.stringify({
          key_id: KEY_ID,
          account_priv: b64uEncode(key.priv),
          account_pub: b64uEncode(key.pub),
        }),
      ),
      senderDeviceId: APP_ID,
      senderKind: "app" as const,
      trust: "peer" as const,
    };
    const call: CortexCall = async <T>(
      method: Parameters<CortexCall>[0],
      path: string,
      body?: unknown,
    ): Promise<T> => {
      const result = await published.call<T>(method, path, body);
      if (path === "/v1/account-key")
        saveAuth({
          accessToken: `header.${Buffer.from(JSON.stringify({ sub: "account-b" })).toString("base64url")}.signature`,
          refreshToken: "b",
          expiresAt: Date.now() / 1000 + 3600,
        });
      return result;
    };
    await adoptOfferedAccountKey({ opened, device, call }).catch(() => false);
    expect(loadAccountKey()).toBeNull();
    expect(published.writes).toEqual([]);
  });

  test("ignores an offer whose private key does not derive the public key it claims", async () => {
    const device = ensureDevice();
    const key = accountKey();
    const opened = {
      plaintext: ENC.encode(
        JSON.stringify({
          key_id: KEY_ID,
          account_priv: b64uEncode(accountKey(8).priv),
          account_pub: b64uEncode(key.pub),
        }),
      ),
      senderDeviceId: APP_ID,
      senderKind: "app" as const,
      trust: "peer" as const,
    };
    expect(await adoptOfferedAccountKey({ opened, device, call: broker([], key).call })).toBe(
      false,
    );
    expect(loadAccountKey()).toBeNull();
  });

  for (const failedStep of ["session_keys", "peers"] as const) {
    test(`revocation survives a failed ${failedStep} erase without a premature notice`, () => {
      const device = ensureDevice();
      saveAccountKey(accountKey());
      ensureSessionKey(crypto.randomUUID());
      savePeer({
        deviceId: APP_ID,
        userId: TEST_USER_ID,
        label: "phone",
        kind: "app",
        pub: new Uint8Array(32),
        verifiedAt: new Date().toISOString(),
      });
      const remove = fs.rmSync;
      const failing = spyOn(fs, "rmSync").mockImplementation((path, options) => {
        if (String(path).includes(failedStep)) throw new Error("erase refused");
        remove(path, options);
      });
      try {
        expect(() =>
          handleAccountTrustBroadcast(
            { event: "revoke", payload: { cli_device_id: device.id } },
            device.id,
          ),
        ).not.toThrow();
        expect(loadAuth()).toBeNull();
        expect(JSON.parse(fs.readFileSync(accountKeyPath(), "utf8")).keys).toEqual({});
        expect(loadAccountTrustRevocationNotice()).toBeNull();
      } finally {
        failing.mockRestore();
      }
      expect(existsSync(pendingErasurePath())).toBe(true);
      retryAccountTrustRevocation();
      expect(existsSync(join(remoteHome(), "session_keys"))).toBe(false);
      expect(listPeers()).toEqual([]);
      expect(loadAccountTrustRevocationNotice()?.reason).toBe("unpaired");
      expect(existsSync(pendingErasurePath())).toBe(false);
    });
  }

  test(
    "a revocation blocked by another process's lock leaves a durable erasure and spares a newer credential",
    async () => {
      const revokedSession = boundSessionKey(TEST_USER_ID);
      saveAccountKey(accountKey());
      signInTestAccount("device", NEWER_USER_ID);
      const stagedCredential = join(home, "newer-credential");
      fs.copyFileSync(authPath(), stagedCredential);
      signInTestAccount();
      const readyMarker = join(home, "holder-ready");
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { renameSync, writeFileSync } from "node:fs";
          writeFileSync(process.env.READY, "");
          await Bun.sleep(${CREDENTIAL_SWAP_DELAY_MS});
          renameSync(process.env.STAGED, process.env.TARGET);
          await Bun.sleep(${WRITER_TEST_TIMEOUT_MS});`,
        ],
        {
          env: { ...process.env, READY: readyMarker, STAGED: stagedCredential, TARGET: authPath() },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      const lockFile = join(remoteHome(), "account_trust.lock");
      try {
        writeFileSync(lockFile, JSON.stringify({ owner: crypto.randomUUID(), pid: holder.pid }));
        const deadline = Date.now() + WRITER_START_TIMEOUT_MS;
        while (!existsSync(readyMarker) && Date.now() < deadline) await Bun.sleep(10);
        expect(existsSync(readyMarker)).toBe(true);

        revokeCurrentAccountTrust("unpaired");

        expect(JSON.parse(fs.readFileSync(pendingErasurePath(), "utf8"))).toMatchObject({
          userId: TEST_USER_ID,
        });
        expect(currentUserId()).toBe(NEWER_USER_ID);
      } finally {
        holder.kill();
        await holder.exited;
        rmSync(lockFile, { force: true });
      }

      retryAccountTrustRevocation();

      expect(existsSync(pendingErasurePath())).toBe(false);
      expect(JSON.parse(fs.readFileSync(accountKeyPath(), "utf8")).keys).toEqual({});
      expect(existsSync(sessionKeyFile(revokedSession))).toBe(false);
      expect(currentUserId()).toBe(NEWER_USER_ID);
    },
    WRITER_TEST_TIMEOUT_MS,
  );

  for (const unreadable of ["", "{"]) {
    test(`an unreadable pending erasure ${JSON.stringify(unreadable)} erases every account before sign-in`, () => {
      saveAccountKey(accountKey());
      loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
      ensureSessionKey(crypto.randomUUID());
      savePeer({
        deviceId: APP_ID,
        userId: TEST_USER_ID,
        label: "phone",
        kind: "app",
        pub: new Uint8Array(32),
        verifiedAt: new Date().toISOString(),
      });
      clearRevokedAuth();
      writeFileSync(pendingErasurePath(), unreadable);

      expect(() => assertAccountSignIn(NEWER_USER_ID)).not.toThrow();
      expect(localTrust()).toEqual(ERASED_TRUST);
      expect(listPeers(null)).toEqual([]);
      expect(existsSync(pendingErasurePath())).toBe(false);
    });
  }

  test("sign-out of this machine clears an unreadable pending erasure", async () => {
    writeFileSync(pendingErasurePath(), "{");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ status: "success", data: {}, request_id: "r" }),
      )) as unknown as typeof fetch;
    try {
      await signOutRemote();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(existsSync(pendingErasurePath())).toBe(false);
  });

  test("a pending erasure for a revoked account keeps the signed-in account's session keys", () => {
    const revokedSession = boundSessionKey(TEST_USER_ID);
    signInTestAccount("device", NEWER_USER_ID);
    const newerSession = boundSessionKey(NEWER_USER_ID);
    writeFileSync(
      pendingErasurePath(),
      JSON.stringify({ userId: TEST_USER_ID, reason: "unpaired", signOut: true }),
    );

    retryAccountTrustRevocation();

    expect(existsSync(pendingErasurePath())).toBe(false);
    expect(existsSync(sessionKeyFile(revokedSession))).toBe(false);
    expect(existsSync(sessionKeyFile(newerSession))).toBe(true);
    expect(currentUserId()).toBe(NEWER_USER_ID);
  });

  test("handles a targeted realtime revoke before the broker disconnects", () => {
    const device = ensureDevice();
    saveAccountKey(accountKey());
    const pendingRoot = loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
    const app = generateDeviceKeyPair();
    savePeer({
      deviceId: APP_ID,
      userId: TEST_USER_ID,
      label: "Test phone",
      kind: "app",
      pub: app.pub,
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(
      handleAccountTrustBroadcast(
        {
          event: "revoke",
          payload: { device_id: crypto.randomUUID(), reason: "unpaired" },
        },
        device.id,
      ),
    ).toBe(false);
    expect(loadAccountKey()).toEqual(accountKey());

    expect(
      handleAccountTrustBroadcast(
        {
          event: "revoke",
          payload: { cli_device_id: device.id, reason: "account_reset" },
        },
        device.id,
      ),
    ).toBe(true);
    expect(loadAuth()).toBeNull();
    expect(loadAccountKey()).toBeNull();
    expect(listPeers()).toEqual([]);
    expect(loadAccountTrustRevocationNotice()).toMatchObject({ reason: "account_reset" });
    expect(loadDevice()).toBeNull();

    const relinkDevice = ensureDevice();
    expect(relinkDevice.id).not.toBe(device.id);
    expect(relinkDevice.pub).not.toEqual(device.pub);
    signInTestAccount();
    // A signed-out identity has no account ownership and is not adopted on sign-in.
    expect(ensureDevice().id).not.toBe(relinkDevice.id);
    expect(loadOrCreateAccountRootCandidate("replace_root", KEY_ID).accountKey.keyId).not.toBe(
      pendingRoot.accountKey.keyId,
    );
  });

  test("mints a fresh relink identity after the old environment returns device_revoked", async () => {
    const device = ensureDevice();
    saveAccountKey(accountKey());
    const revokedAccessToken = loadAuth()?.accessToken;
    if (!revokedAccessToken) throw new Error("missing test credential");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          status: "error",
          error_code: "device_revoked",
          message: "this device was unlinked",
          request_id: "revoked-request",
        }),
        { status: 410, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;
    try {
      await expect(
        cortexFetch("/v1/environments", { method: "GET", token: "another-device-token" }),
      ).rejects.toMatchObject({ code: "device_revoked", httpStatus: 410 });
      expect(loadAccountKey()).toEqual(accountKey());

      await expect(
        cortexFetch("/v1/environments", {
          method: "GET",
          token: revokedAccessToken,
        }),
      ).rejects.toMatchObject({
        name: CortexApiError.name,
        code: "device_revoked",
        httpStatus: 410,
      });
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(loadAuth()).toBeNull();
    expect(loadAccountKey()).toBeNull();
    expect(loadAccountTrustRevocationNotice()).toMatchObject({ reason: "unpaired" });
    expect(loadDevice()).toBeNull();

    const relinkDevice = ensureDevice();
    expect(relinkDevice.id).not.toBe(device.id);
    expect(relinkDevice.pub).not.toEqual(device.pub);
    signInTestAccount();
    // A signed-out identity has no account ownership and is not adopted on sign-in.
    expect(ensureDevice().id).not.toBe(relinkDevice.id);

    const accountDevice = ensureDevice();
    let registeredId = "";
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      registeredId = (JSON.parse(String(init?.body)) as { id: string }).id;
      return new Response(
        JSON.stringify({
          status: "success",
          data: { environment_id: registeredId, created: true },
          request_id: "fresh-registration",
        }),
      );
    }) as typeof fetch;
    try {
      expect((await registerDeviceEnvironment()).id).toBe(accountDevice.id);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(registeredId).toBe(accountDevice.id);
    expect(registeredId).not.toBe(device.id);
  });

  test("retries a full-session tombstone conflict without the revoked id", async () => {
    signInTestAccount("full");
    const device = ensureDevice();
    saveAccountKey(accountKey());
    const pendingRoot = loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
    const app = generateDeviceKeyPair();
    savePeer({
      deviceId: APP_ID,
      userId: TEST_USER_ID,
      label: "Test phone",
      kind: "app",
      pub: app.pub,
      verifiedAt: "2026-01-01T00:00:00.000Z",
    });
    const freshEnvironmentId = crypto.randomUUID();
    const registrations: Array<{ id?: string }> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id?: string };
      registrations.push(body);
      if (registrations.length === 1) {
        return new Response(
          JSON.stringify({
            status: "error",
            error_code: "conflict",
            message: "environment id was revoked",
            request_id: "tombstone-conflict",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          status: "success",
          data: { environment_id: freshEnvironmentId, created: true },
          request_id: "fresh-registration",
        }),
      );
    }) as typeof fetch;
    let registered: ReturnType<typeof ensureDevice>;
    try {
      registered = await registerDeviceEnvironment();
    } finally {
      globalThis.fetch = realFetch;
    }

    expect(registrations.map((registration) => registration.id)).toEqual([device.id, undefined]);
    expect(registered.id).toBe(freshEnvironmentId);
    expect(registered.id).not.toBe(device.id);
    expect(registered.pub).not.toEqual(device.pub);
    expect(loadAuth()).not.toBeNull();
    expect(loadAccountKey()).toBeNull();
    expect(listPeers()).toEqual([]);
    expect(loadAccountTrustRevocationNotice()).toMatchObject({ reason: "unpaired" });
    expect(loadOrCreateAccountRootCandidate("replace_root", KEY_ID).accountKey.keyId).not.toBe(
      pendingRoot.accountKey.keyId,
    );
  });

  test("sign-out forgets the account key and leaves the account", async () => {
    saveAccountKey(accountKey());
    loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
    const sessionId = crypto.randomUUID();
    const sessionKey = ensureSessionKey(sessionId);
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ status: "success", data: {}, request_id: "r" }));
    }) as typeof fetch;
    try {
      await signOutRemote();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(localTrust()).toEqual(ERASED_TRUST);
    expect(ensureSessionKey(sessionId)).not.toEqual(sessionKey);
    expect(calls.some((url) => url.endsWith("/v1/pairings/unpair"))).toBe(true);
  });

  test.each([
    "unpaired",
    "root_replaced",
    "account_reset",
  ] as const)("a %s revoke erases the root, pending root and every session key before its notice", (reason) => {
    const device = ensureDevice();
    saveAccountKey(accountKey());
    loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
    const sessionId = crypto.randomUUID();
    const sessionKey = ensureSessionKey(sessionId);
    ensureSessionKey(crypto.randomUUID());
    const noticeTrust: LocalTrust[] = [];
    const stopNotices = subscribeRemoteInvalidated(() => noticeTrust.push(localTrust()));
    try {
      handleAccountTrustBroadcast(
        { event: "revoke", payload: { cli_device_id: device.id, reason } },
        device.id,
      );
      handleAccountTrustBroadcast(
        { event: "revoke", payload: { cli_device_id: device.id, reason } },
        device.id,
      );
    } finally {
      stopNotices();
    }

    expect(localTrust()).toEqual(ERASED_TRUST);
    expect(noticeTrust).toEqual([ERASED_TRUST]);
    expect(loadAccountTrustRevocationNotice()).toMatchObject({ reason });
    expect(ensureSessionKey(sessionId)).not.toEqual(sessionKey);
  });

  test("replaces the trust files whole, so an interrupted write leaves the previous file", () => {
    saveAccountKey(accountKey());
    const candidate = loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
    const pendingRootPath = join(remoteHome(), "account_root_pending.json");
    const keyInode = statSync(accountKeyPath()).ino;
    const pendingRootInode = statSync(pendingRootPath).ino;

    saveAccountKey(accountKey(8));
    clearAccountRootCandidate(currentUserId()!, candidate.accountKey.keyId);

    expect(statSync(accountKeyPath()).ino).not.toBe(keyInode);
    expect(statSync(pendingRootPath).ino).not.toBe(pendingRootInode);
  });

  test(
    "a process that read the key before revocation cannot store it back afterwards",
    async () => {
      saveAccountKey(accountKey());
      const readMarker = join(home, "writer-read");
      const resumeMarker = join(home, "writer-resume");
      const writer = Bun.spawn([process.execPath, "test", WRITER_FIXTURE], {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OTHERSIDE_REMOTE_HOME: remoteHome(),
          ACCOUNT_KEY_WRITER_READ: readMarker,
          ACCOUNT_KEY_WRITER_RESUME: resumeMarker,
          ACCOUNT_KEY_WRITER_KEY_ID: KEY_ID,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const deadline = Date.now() + WRITER_START_TIMEOUT_MS;
      while (!existsSync(readMarker) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(readMarker)).toBe(true);

      writeFileSync(resumeMarker, "");
      revokeCurrentAccountTrust("unpaired");
      const [exitCode, output] = await Promise.all([
        writer.exited,
        new Response(writer.stderr).text(),
      ]);
      expect({ exitCode, output }).toMatchObject({ exitCode: 0 });

      signInTestAccount();
      expect(loadAccountKey()).toBeNull();
      expect(loadAccountTrustRevocationNotice()).toMatchObject({ reason: "unpaired" });
    },
    WRITER_TEST_TIMEOUT_MS,
  );
});
