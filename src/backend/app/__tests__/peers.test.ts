import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadPeer,
  registerDeviceEnvironment,
  removeLocalPeerFile,
  removePeer,
  savePeer,
  signOutRemote,
  touchPeer,
} from "@/backend/app/peers.ts";
import { _resetRegisterEnvironmentDedupeForTests } from "@/backend/shared/api.ts";
import { saveAuth } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import { b64uEncode, generateDeviceKeyPair } from "@/backend/shared/e2ee.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const originalFetch = globalThis.fetch;
const originalRemoteHome = process.env.OTHERSIDE_REMOTE_HOME;
let home: string | null = null;

function accessToken(userId: string, scope = "full"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify({ sub: userId, scp: scope })).toString("base64url");
  return `${header}.${claims}.signature`;
}

function signIn(userId: string, scope = "full"): void {
  saveAuth({
    accessToken: accessToken(userId, scope),
    refreshToken: `refresh-${userId}`,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalRemoteHome === undefined) delete process.env.OTHERSIDE_REMOTE_HOME;
  else process.env.OTHERSIDE_REMOTE_HOME = originalRemoteHome;
  if (home) removeScratch(home);
  home = null;
});

describe("peer path confinement", () => {
  for (const deviceId of [
    "../auth",
    "/absolute",
    "..%2fauth",
    "7F3A2B1C-0D4E-4F5A-8B6C-9D0E1F2A3B4C",
  ]) {
    test(`refuses ${deviceId} at every peer entry point`, async () => {
      home = mkdtempSync(join(tmpdir(), "otherside-peer-path-"));
      process.env.OTHERSIDE_REMOTE_HOME = home;
      const outside = join(home, "auth.json");
      writeFileSync(outside, "unchanged");
      const peer = {
        deviceId,
        userId: "account-a",
        label: "test",
        kind: "app" as const,
        pub: new Uint8Array(32),
        verifiedAt: new Date().toISOString(),
      };
      expect(() => savePeer(peer)).toThrow();
      expect(() => loadPeer(deviceId)).toThrow();
      expect(() => removeLocalPeerFile(deviceId)).toThrow();
      expect(() => touchPeer(deviceId)).toThrow();
      await expect(removePeer(deviceId)).rejects.toThrow();
      expect(readFileSync(outside, "utf8")).toBe("unchanged");
    });
  }
});

describe("remote sign-out", () => {
  test("releases pairings with the live token before dropping credentials", async () => {
    home = mkdtempSync(join(tmpdir(), "otherside-signout-test-"));
    process.env.OTHERSIDE_REMOTE_HOME = home;
    signIn("account-a");
    const device = ensureDevice();
    savePeer({
      deviceId: "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c",
      userId: "account-a",
      label: "Test app",
      kind: "app",
      pub: new Uint8Array(32),
      verifiedAt: new Date().toISOString(),
    });
    const calls: { path: string; authorized: boolean }[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        calls.push({
          path: new URL(url).pathname,
          authorized: (headers.get("Authorization") ?? "").startsWith("Bearer "),
        });
        return Response.json({
          status: "success",
          data: { ok: true },
          request_id: `request-${calls.length}`,
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    await signOutRemote();

    const unpairCall = calls.find((call) => call.path === "/v1/pairings/unpair");
    expect(unpairCall).toEqual({ path: "/v1/pairings/unpair", authorized: true });
    expect(existsSync(join(home, "peers", "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c.json"))).toBe(
      false,
    );
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("");
    // Signing back into the same account resolves the durable device id (it
    // names this install's backend environment row); only the keypair rotated.
    signIn("account-a");
    const after = ensureDevice();
    expect(after.id).toBe(device.id);
    expect(after.pub).not.toEqual(device.pub);
  });

  test("unpair self-revokes the last device-scoped credential", async () => {
    home = mkdtempSync(join(tmpdir(), "otherside-device-unpair-test-"));
    process.env.OTHERSIDE_REMOTE_HOME = home;
    signIn("account-device", "device");
    ensureDevice();
    savePeer({
      deviceId: "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c",
      userId: "account-device",
      label: "Test companion",
      kind: "app",
      pub: new Uint8Array(32),
      verifiedAt: new Date().toISOString(),
    });
    const calls: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(new URL(url).pathname);
        return Response.json({
          status: "success",
          data: { revoked: true },
          request_id: `request-${calls.length}`,
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    await removePeer("7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c");

    expect(calls).toEqual(["/v1/pairings/unpair", "/v1/auth/device/revoke"]);
    expect(existsSync(join(home, "peers", "7f3a2b1c-0d4e-4f5a-8b6c-9d0e1f2a3b4c.json"))).toBe(
      false,
    );
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("");
  });

  test("self-revokes a device credential before clearing it locally", async () => {
    home = mkdtempSync(join(tmpdir(), "otherside-device-revoke-test-"));
    process.env.OTHERSIDE_REMOTE_HOME = home;
    signIn("account-device", "device");
    const calls: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(new URL(url).pathname);
        return Response.json({
          status: "success",
          data: { revoked: true },
          request_id: "request-device-revoke",
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    await signOutRemote();

    expect(calls).toEqual(["/v1/auth/device/revoke"]);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("");
  });
});

describe("account-scoped environment identities", () => {
  const registrations: Array<{ user: string; id: string | undefined }> = [];
  let rejectId = "";

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "otherside-identity-test-"));
    process.env.OTHERSIDE_REMOTE_HOME = home;
    registrations.length = 0;
    rejectId = "";
    _resetRegisterEnvironmentDedupeForTests();
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/v1/environments")) {
          const body = JSON.parse(String(init?.body)) as { id?: string };
          const token = new Headers(init?.headers).get("Authorization")!.slice(7);
          const user = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub;
          registrations.push({ user, id: body.id });
          if (body.id === rejectId) {
            return Response.json(
              {
                status: "error",
                error_code: "conflict",
                message: "environment id owned by another user",
                request_id: "foreign",
              },
              { status: 409 },
            );
          }
          return Response.json({
            status: "success",
            data: { environment_id: body.id ?? "fresh-environment" },
            request_id: "registered",
          });
        }
        return Response.json({ status: "success", data: { ok: true }, request_id: "other" });
      },
      { preconnect: originalFetch.preconnect },
    );
  });

  test("signing out and back in registers again instead of replaying a cached result", async () => {
    signIn("account-a");
    const original = await registerDeviceEnvironment();
    await signOutRemote();
    signIn("account-a");
    rejectId = original.id;
    const renewed = await registerDeviceEnvironment();
    expect(registrations).toEqual([
      { user: "account-a", id: original.id },
      { user: "account-a", id: original.id },
      { user: "account-a", id: undefined },
    ]);
    expect(renewed.id).toBe("fresh-environment");
    expect(ensureDevice().id).toBe(renewed.id);
  });

  test("an account switch never registers the device captured for the first account", async () => {
    signIn("account-a");
    const first = await registerDeviceEnvironment();
    await signOutRemote();
    signIn("account-b");
    const second = await registerDeviceEnvironment();
    expect(second.id).not.toBe(first.id);
    expect(registrations).toEqual([
      { user: "account-a", id: first.id },
      { user: "account-b", id: second.id },
    ]);
    signIn("account-a");
    expect(ensureDevice().id).toBe(first.id);
  });

  for (const format of ["legacy", "unscoped", "other-account"] as const) {
    test(`does not adopt another user's ${format} entry`, async () => {
      signIn("account-a");
      const foreign = ensureDevice();
      const store = JSON.parse(readFileSync(join(home!, "device.json"), "utf8"));
      const entry = store.devices["account-a"];
      const fixture =
        format === "legacy"
          ? entry
          : {
              version: 2,
              devices: { [format === "unscoped" ? "__legacy__" : "account-a"]: entry },
            };
      writeFileSync(join(home!, "device.json"), JSON.stringify(fixture));
      signIn("account-b");
      const registered = await registerDeviceEnvironment();
      expect(registered.id).not.toBe(foreign.id);
      expect(registrations).toEqual([{ user: "account-b", id: registered.id }]);
    });
  }

  test("a foreign id in the current account slot recovers with an id-less registration", async () => {
    signIn("account-a");
    const device = ensureDevice();
    rejectId = device.id;
    const registered = await registerDeviceEnvironment();
    expect(registrations).toEqual([
      { user: "account-a", id: device.id },
      { user: "account-a", id: undefined },
    ]);
    expect(registered.id).toBe("fresh-environment");
    expect(registered.pub).not.toEqual(device.pub);
  });

  test("an account switch during registration cannot overwrite the next account's device", async () => {
    signIn("account-a");
    ensureDevice();
    const registering = registerDeviceEnvironment();
    signIn("account-b");
    const second = ensureDevice();
    await expect(registering).rejects.toMatchObject({ code: "account_changed" });
    expect(registrations).toHaveLength(0);
    expect(ensureDevice().id).toBe(second.id);
  });
});

interface BrokerRow {
  fingerprint: string;
}

/**
 * Answers environment registrations the way the broker does for one account: a
 * known id renews its row, an unknown id resolves to the live row that already
 * carries its fingerprint, and anything else becomes a new row.
 */
function fakeEnvironmentBroker(rows: Map<string, BrokerRow>): typeof fetch {
  return Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { id: string; fingerprint_hash: string };
      const sameFingerprint = [...rows].find(
        ([, row]) => row.fingerprint === body.fingerprint_hash,
      );
      const known = rows.has(body.id);
      const environmentId = known ? body.id : (sameFingerprint?.[0] ?? body.id);
      rows.set(environmentId, { fingerprint: body.fingerprint_hash });
      return Response.json({
        status: "success",
        data: { environment_id: environmentId, created: !known && !sameFingerprint },
        request_id: `request-${rows.size}`,
      });
    },
    { preconnect: originalFetch.preconnect },
  );
}

describe("environment registration on a machine with several installs", () => {
  const homes: string[] = [];

  function useInstall(prefix: string): string {
    const installHome = mkdtempSync(join(tmpdir(), prefix));
    homes.push(installHome);
    process.env.OTHERSIDE_REMOTE_HOME = installHome;
    signIn("account-shared");
    return installHome;
  }

  afterEach(() => {
    _resetRegisterEnvironmentDedupeForTests();
    for (const installHome of homes.splice(0)) {
      removeScratch(installHome);
    }
  });

  test("a second install registers its own environment instead of taking the first's", async () => {
    const rows = new Map<string, BrokerRow>();
    globalThis.fetch = fakeEnvironmentBroker(rows);

    useInstall("otherside-install-a-");
    const first = await registerDeviceEnvironment();
    useInstall("otherside-install-b-");
    const second = await registerDeviceEnvironment();

    expect(second.id).not.toBe(first.id);
    expect([...rows.keys()].sort()).toEqual([first.id, second.id].sort());
  });

  test("an install paired before the upgrade keeps its environment id and keys", async () => {
    const legacyId = "0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
    const keys = generateDeviceKeyPair();
    const rows = new Map<string, BrokerRow>([[legacyId, { fingerprint: "machine-fingerprint" }]]);
    globalThis.fetch = fakeEnvironmentBroker(rows);
    const installHome = useInstall("otherside-install-legacy-");
    const storedDevice = {
      id: legacyId,
      name: "test-host",
      priv_b64: b64uEncode(keys.priv),
      pub_b64: b64uEncode(keys.pub),
      created_at: "2026-01-01T00:00:00.000Z",
    };
    writeFileSync(
      join(installHome, "device.json"),
      JSON.stringify({ version: 2, devices: { "account-shared": storedDevice } }),
    );

    const registered = await registerDeviceEnvironment();

    expect(registered.id).toBe(legacyId);
    expect(registered.pub).toEqual(keys.pub);
    expect([...rows.keys()]).toEqual([legacyId]);
  });

  test("an install that lost its device record resumes its own environment", async () => {
    const rows = new Map<string, BrokerRow>();
    globalThis.fetch = fakeEnvironmentBroker(rows);
    const installHome = useInstall("otherside-install-lost-");
    const original = await registerDeviceEnvironment();
    rmSync(join(installHome, "device.json"));
    _resetRegisterEnvironmentDedupeForTests();

    const resumed = await registerDeviceEnvironment();

    expect(resumed.id).toBe(original.id);
    expect(ensureDevice().id).toBe(original.id);
  });
});
