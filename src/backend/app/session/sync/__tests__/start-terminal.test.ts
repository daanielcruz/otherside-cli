import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setRemoteEnabled } from "@/backend/app/session/state.ts";
import { installFakeSocketIo } from "@/backend/shared/__tests__/fake-socket.ts";
import {
  ERASED_TRUST,
  localTrust,
  signInTestAccount,
} from "@/backend/shared/__tests__/local-trust.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { clearRevokedAuth, currentUserId, saveAuth } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import { remoteHome } from "@/backend/shared/paths.ts";
import {
  bindSessionOwner,
  ensureSessionKey,
  eraseSessionKeys,
  hasRemoteDeletionMarker,
  loadSyncedAnchor,
  persistSyncedAnchor,
  pruneOrphanedSessionOwners,
  rebindSessionOwner,
} from "@/backend/shared/session-crypto.ts";
import {
  _resetBackgroundTaskProviderForTests,
  registerBackgroundTaskProvider,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";
import { getRemoteSyncStatus, subscribeRemoteSyncStatus } from "@/kernel/channels/remote-sync.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import {
  _resetModelCatalogProviderForTests,
  catalogModels,
  registerModelCatalogProvider,
} from "@/kernel/storage/model-catalog.ts";
import {
  _resetProviderUsageProviderForTests,
  emptyUsageSnapshot,
  registerProviderUsageProvider,
  usageByProviderFromRecords,
} from "@/kernel/storage/provider-usage.ts";

function isRegistered(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch {
    return false;
  }
}

/**
 * A live sync reads the model catalog, the provider usage and the background
 * tasks through the kernel channels the composition root fills. Fixtures fill
 * the ones nothing registered yet, and only those are cleared afterwards.
 */
function seedLiveSyncChannels(): () => void {
  const resets: Array<() => void> = [];
  if (!isRegistered(catalogModels)) {
    registerModelCatalogProvider({
      catalogModels: () => [],
      findCatalogModel: () => undefined,
      catalogProviderConfig: () => undefined,
    });
    resets.push(_resetModelCatalogProviderForTests);
  }
  if (!isRegistered(() => usageByProviderFromRecords([]))) {
    registerProviderUsageProvider({
      latestContextUsageSnapshotFromSessionRecords: () => null,
      usageByProviderFromRecords: () => ({}),
      fetchUsageSnapshot: async () => emptyUsageSnapshot(),
    });
    resets.push(_resetProviderUsageProviderForTests);
  }
  if (!isRegistered(() => subscribeBackgroundTaskCompletion(() => {})())) {
    registerBackgroundTaskProvider({
      subscribeCompletion: () => () => {},
    });
    resets.push(_resetBackgroundTaskProviderForTests);
  }
  return () => {
    for (const reset of resets) reset();
  };
}

const fakeSocketIo = await installFakeSocketIo();
const {
  getLastRemoteBootstrapFailure,
  getSuspendedRemoteSessionId,
  isRemoteSyncSuspended,
  resumeRemoteSync,
  suspendRemoteSync,
} = await import("../bootstrap.ts");
const { notifyRemoteInvalidated } = await import("../status.ts");
const { startSync } = await import("../start.ts");
const { activateStringViewRemoteSync } = await import("@/ui/app/remote/string-view-remote-sync.ts");
const clearLiveSyncChannels = seedLiveSyncChannels();

afterAll(() => {
  clearLiveSyncChannels();
  fakeSocketIo.restore();
});

const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const originalFetch = globalThis.fetch;

/** One broker answer per request: a success envelope, or an error code with its status. */
type Answer = { data: unknown } | { errorCode: string; status: number };

function installBroker(answer: (method: string, path: string) => Answer): void {
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const reply = answer(init?.method ?? "GET", url.pathname);
    if ("data" in reply) {
      return Response.json({ status: "success", data: reply.data, request_id: "request-1" });
    }
    return Response.json(
      {
        status: "error",
        error_code: reply.errorCode,
        message: reply.errorCode,
        request_id: "request-1",
      },
      { status: reply.status },
    );
  };
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
}

function answerOk(method: string, path: string): Answer {
  if (method === "POST" && path === "/v1/environments") {
    return { data: { environment_id: ensureDevice().id } };
  }
  return { data: method === "GET" ? [] : {} };
}

const broker: Broker = {
  read: () => ({ provider: "anthropic", model: "placeholder-model", permissionMode: "default" }),
  subscribe: () => () => {},
  dispatch: () => {},
};

function newSession(): Session {
  return { id: crypto.randomUUID(), cwd: "/placeholder/project", records: [], usageRecords: [] };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("a live session sync told the session or the device has ended", () => {
  let home: string;
  let savedHome: string | undefined;
  let savedConfigDir: string | undefined;
  let savedRemoteHome: string | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    resumeRemoteSync();
    savedHome = process.env.HOME;
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    savedRemoteHome = process.env.OTHERSIDE_REMOTE_HOME;
    home = mkdtempSync(join(tmpdir(), "sync-terminal-"));
    process.env.HOME = home;
    process.env.OTHERSIDE_CONFIG_DIR = home;
    delete process.env.OTHERSIDE_REMOTE_HOME;
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    resumeRemoteSync();
    globalThis.fetch = originalFetch;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedRemoteHome === undefined) delete process.env.OTHERSIDE_REMOTE_HOME;
    else process.env.OTHERSIDE_REMOTE_HOME = savedRemoteHome;
    removeScratch(home);
  });

  test("legacy remote state keeps its owner through credential and key erasure", () => {
    const session = newSession();
    const owner = currentUserId();
    ensureSessionKey(session.id);
    clearRevokedAuth();
    eraseSessionKeys();
    saveAuth({
      accessToken: `header.${Buffer.from(JSON.stringify({ sub: "account-b" })).toString("base64url")}.signature`,
      refreshToken: "b",
      expiresAt: Date.now() / 1000 + 3600,
    });
    expect(bindSessionOwner(session.id, "account-b")).toBe(false);
    expect(
      JSON.parse(readFileSync(join(remoteHome(), "session_owners", `${session.id}.json`), "utf8"))
        .user_id,
    ).toBe(owner);
  });

  test("never syncs a session tagged with another account", async () => {
    const session = newSession();
    const owners = join(remoteHome(), "session_owners");
    mkdirSync(owners, { recursive: true });
    const ownerPath = join(owners, `${session.id}.json`);
    writeFileSync(ownerPath, JSON.stringify({ user_id: "another-account" }));
    let requests = 0;
    installBroker((method, path) => {
      requests += 1;
      return answerOk(method, path);
    });
    const handle = await startSync(ensureDevice(), session, broker);
    handle?.stop();
    expect(handle).toBeNull();
    expect(requests).toBe(0);
    expect(JSON.parse(readFileSync(ownerPath, "utf8"))).toEqual({ user_id: "another-account" });
  });

  test("tags an unowned session with the bound account before its first upload", async () => {
    const session = newSession();
    const ownerPath = join(remoteHome(), "session_owners", `${session.id}.json`);
    const seenOwners: string[] = [];
    installBroker((method, path) => {
      if (method === "POST" && path === "/v1/sessions") {
        seenOwners.push(JSON.parse(readFileSync(ownerPath, "utf8")).user_id);
      }
      return answerOk(method, path);
    });
    const handle = await startSync(ensureDevice(), session, broker);
    await settle();
    handle?.stop();
    expect(seenOwners).toEqual([currentUserId()!]);
  });

  test("a device_revoked registration revokes local trust without marking the session deleted", async () => {
    const session = newSession();
    installBroker((method, path) =>
      method === "POST" && path === "/v1/sessions"
        ? { errorCode: "device_revoked", status: 410 }
        : answerOk(method, path),
    );

    const handle = await startSync(ensureDevice(), session, broker);
    await settle();
    handle?.stop();

    expect(localTrust()).toEqual(ERASED_TRUST);
    expect(getRemoteSyncStatus()).toBe("disconnected");
    expect(hasRemoteDeletionMarker(session.id)).toBe(false);
  });

  test("a device_revoked event read revokes local trust without marking the session deleted", async () => {
    const session = newSession();
    let revoked = false;
    installBroker((method, path) =>
      revoked && path === `/v1/sessions/${session.id}/events`
        ? { errorCode: "device_revoked", status: 410 }
        : answerOk(method, path),
    );

    const handle = await startSync(ensureDevice(), session, broker);
    await settle();
    revoked = true;
    for (const socket of fakeSocketIo.sockets) socket.serverEmit("connect");
    await settle();
    handle?.stop();

    expect(localTrust()).toEqual(ERASED_TRUST);
    expect(hasRemoteDeletionMarker(session.id)).toBe(false);
  });

  test("owner mismatch suspends sync without flashing connecting", async () => {
    const session = newSession();
    const owners = join(remoteHome(), "session_owners");
    mkdirSync(owners, { recursive: true });
    writeFileSync(
      join(owners, `${session.id}.json`),
      JSON.stringify({ user_id: "another-account" }),
    );
    const statuses: string[] = [];
    const unsubscribe = subscribeRemoteSyncStatus((status) => statuses.push(status));
    let requests = 0;
    installBroker((method, path) => {
      requests += 1;
      return answerOk(method, path);
    });
    try {
      const first = await startSync(ensureDevice(), session, broker);
      expect(first).toBeNull();
      expect(isRemoteSyncSuspended()).toBe(true);
      expect(getLastRemoteBootstrapFailure()).toBe("session_owner_mismatch");
      expect(getSuspendedRemoteSessionId()).toBe(session.id);
      expect(statuses).not.toContain("connecting");
      expect(getRemoteSyncStatus()).toBe("disconnected");

      const second = await startSync(ensureDevice(), session, broker);
      expect(second).toBeNull();
      expect(requests).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  test("rebindSessionOwner clears the prior key, updates ownership, and lets sync connect", async () => {
    const session = newSession();
    const oldKey = ensureSessionKey(session.id);
    const owners = join(remoteHome(), "session_owners");
    mkdirSync(owners, { recursive: true });
    writeFileSync(
      join(owners, `${session.id}.json`),
      JSON.stringify({ user_id: "another-account" }),
    );
    const userId = currentUserId();
    if (!userId) throw new Error("expected signed-in test account");

    expect(rebindSessionOwner(session.id, "wrong-user")).toBe(false);
    expect(rebindSessionOwner(session.id, userId)).toBe(true);
    expect(existsSync(join(remoteHome(), "session_keys", `${session.id}.json`))).toBe(false);
    expect(JSON.parse(readFileSync(join(owners, `${session.id}.json`), "utf8")).user_id).toBe(
      userId,
    );

    const newKey = ensureSessionKey(session.id);
    expect(newKey).not.toEqual(oldKey);
    installBroker((method, path) => answerOk(method, path));
    const handle = await startSync(ensureDevice(), session, broker);
    try {
      expect(handle).not.toBeNull();
    } finally {
      handle?.stop();
    }
  });

  test("pruneOrphanedSessionOwners drops only expired orphaned UUID files and skips symlinks", () => {
    const liveId = crypto.randomUUID();
    const freshOrphanId = crypto.randomUUID();
    const expiredOrphanId = crypto.randomUUID();
    const symlinkId = crypto.randomUUID();
    const owners = join(remoteHome(), "session_owners");
    mkdirSync(owners, { recursive: true });

    const livePath = join(owners, `${liveId}.json`);
    const freshPath = join(owners, `${freshOrphanId}.json`);
    const expiredPath = join(owners, `${expiredOrphanId}.json`);
    const outsideTarget = join(home, "outside.json");
    const symlinkPath = join(owners, `${symlinkId}.json`);
    const nonUuidPath = join(owners, "notes.json");

    writeFileSync(livePath, JSON.stringify({ user_id: "acct-a" }));
    writeFileSync(freshPath, JSON.stringify({ user_id: "acct-a" }));
    writeFileSync(expiredPath, JSON.stringify({ user_id: "acct-a" }));
    writeFileSync(outsideTarget, JSON.stringify({ user_id: "acct-a" }));
    symlinkSync(outsideTarget, symlinkPath);
    writeFileSync(nonUuidPath, JSON.stringify({ user_id: "acct-a" }));

    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(livePath, twoDaysAgo, twoDaysAgo);
    utimesSync(expiredPath, twoDaysAgo, twoDaysAgo);

    const removed = pruneOrphanedSessionOwners(new Set([liveId]));
    expect(removed).toBe(1);
    expect(existsSync(livePath)).toBe(true);
    expect(existsSync(freshPath)).toBe(true);
    expect(existsSync(expiredPath)).toBe(false);
    expect(existsSync(symlinkPath)).toBe(true);
    expect(existsSync(outsideTarget)).toBe(true);
    expect(existsSync(nonUuidPath)).toBe(true);
  });

  test("switching session or invalidating remote resumes suspended sync", () => {
    const sessionA = newSession();
    const sessionB = newSession();
    const depsFor = (session: Session) =>
      ({ session, broker }) as unknown as Parameters<typeof activateStringViewRemoteSync>[0];
    const stopA = activateStringViewRemoteSync(depsFor(sessionA));
    try {
      suspendRemoteSync("session_owner_mismatch");
      expect(isRemoteSyncSuspended()).toBe(true);
      notifyRemoteInvalidated();
      expect(isRemoteSyncSuspended()).toBe(false);

      suspendRemoteSync("session_owner_mismatch");
      expect(isRemoteSyncSuspended()).toBe(true);
    } finally {
      stopA();
    }

    const stopB = activateStringViewRemoteSync(depsFor(sessionB));
    try {
      expect(isRemoteSyncSuspended()).toBe(false);
    } finally {
      stopB();
    }
  });

  test("quotaInterval re-broadcasts available_models alongside provider_quota", async () => {
    const session = newSession();
    const capturedIntervals: Array<{ fn: () => void; ms: number }> = [];
    const realSetInterval = globalThis.setInterval;
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
      fn: Parameters<typeof setInterval>[0],
      ms?: number,
    ) => {
      if (typeof fn === "function" && ms === 60000) {
        capturedIntervals.push({ fn: fn as () => void, ms });
      }
      return realSetInterval(fn, ms);
    }) as typeof setInterval);
    installBroker((method, path) => answerOk(method, path));
    let handle: Awaited<ReturnType<typeof startSync>> = null;
    try {
      handle = await startSync(ensureDevice(), session, broker);
      await settle();
      expect(capturedIntervals.length).toBeGreaterThan(0);

      const sentBefore = fakeSocketIo.sockets.reduce((sum, s) => sum + s.emitted.length, 0);
      capturedIntervals[0]?.fn();
      await settle();
      const eventsAfter = fakeSocketIo.sockets
        .flatMap((s) => s.emitted.slice(sentBefore))
        .map((frame) => frame.event);
      expect(eventsAfter.some((e) => e === "broadcast")).toBe(true);
    } finally {
      handle?.stop();
      intervalSpy.mockRestore();
    }
  });

  test("a session_deleted registration marks the session deleted and keeps local trust", async () => {
    const session = newSession();
    installBroker((method, path) =>
      method === "POST" && path === "/v1/sessions"
        ? { errorCode: "session_deleted", status: 410 }
        : answerOk(method, path),
    );

    const handle = await startSync(ensureDevice(), session, broker);
    await settle();
    handle?.stop();

    expect(localTrust().auth).toBe(true);
    expect(hasRemoteDeletionMarker(session.id)).toBe(true);
    expect(getLastRemoteBootstrapFailure()).toBe("session_deleted");
  });

  test("a refused session stays off until Remote is turned on again, which offers it once more", async () => {
    const session = newSession();
    let refused = true;
    let registrations = 0;
    installBroker((method, path) => {
      if (method !== "POST" || path !== "/v1/sessions") return answerOk(method, path);
      registrations += 1;
      return refused ? { errorCode: "session_deleted", status: 410 } : answerOk(method, path);
    });
    setRemoteEnabled(true);
    const deps = { session, broker } as unknown as Parameters<
      typeof activateStringViewRemoteSync
    >[0];
    session.records.push({ type: "session_meta", remoteEnabled: true } as never);
    const deactivate = activateStringViewRemoteSync(deps);
    try {
      await settle();
      expect(registrations).toBe(1);
      expect(getRemoteSyncStatus()).toBe("disconnected");

      notifyRemoteInvalidated();
      await settle();
      expect(registrations).toBe(1);
      expect(getLastRemoteBootstrapFailure()).toBe("session_deleted");

      refused = false;
      setRemoteEnabled(false);
      setRemoteEnabled(true);
      await settle();
      expect(registrations).toBe(2);
      expect(getRemoteSyncStatus()).toBe("active");
      expect(getLastRemoteBootstrapFailure()).toBeNull();
      expect(hasRemoteDeletionMarker(session.id)).toBe(false);
    } finally {
      deactivate();
      setRemoteEnabled(false);
    }
  });

  test("a mark written before expired and deleted sessions were told apart does not block sync", async () => {
    const session = newSession();
    ensureSessionKey(session.id);
    const keyPath = join(remoteHome(), "session_keys", `${session.id}.json`);
    const stored = JSON.parse(readFileSync(keyPath, "utf8"));
    eraseSessionKeys();
    mkdirSync(join(remoteHome(), "session_keys"), { recursive: true });
    writeFileSync(keyPath, JSON.stringify({ ...stored, remote_deleted: true }));
    installBroker(answerOk);

    const handle = await startSync(ensureDevice(), session, broker);
    await settle();
    expect(getRemoteSyncStatus()).toBe("active");
    handle?.stop();
  });

  test("an expired session registers again and sends its history from the start", async () => {
    const session = newSession();
    bindSessionOwner(session.id, currentUserId()!);
    persistSyncedAnchor(session.id, "11111111-1111-4111-8111-111111111111");
    installBroker((method, path) =>
      method === "GET" && path === `/v1/sessions/${session.id}`
        ? { errorCode: "not_found", status: 404 }
        : answerOk(method, path),
    );

    const handle = await startSync(ensureDevice(), session, broker);
    await settle();
    expect(getRemoteSyncStatus()).toBe("active");
    expect(loadSyncedAnchor(session.id)).toBeNull();
    handle?.stop();
  });
});
