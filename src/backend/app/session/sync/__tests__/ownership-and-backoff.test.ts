import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFakeSocketIo } from "@/backend/shared/__tests__/fake-socket.ts";
import { signInTestAccount } from "@/backend/shared/__tests__/local-trust.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { _resetRegisterEnvironmentDedupeForTests } from "@/backend/shared/api.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import {
  bindSessionOwner,
  hasRemoteDeletionMarker,
  loadSyncedAnchor,
  persistSyncedAnchor,
} from "@/backend/shared/session-crypto.ts";
import {
  _resetBackgroundTaskProviderForTests,
  registerBackgroundTaskProvider,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";
import {
  getRemoteSyncRetryAt,
  getRemoteSyncStatus,
  setRemoteSyncRetryAt,
  setRemoteSyncStatus,
} from "@/kernel/channels/remote-sync.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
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
import { FakeSyncClock } from "./fake-clock.ts";

function isRegistered(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch {
    return false;
  }
}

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
const { setRemoteEnabled } = await import("@/backend/app/session/state.ts");
const { isRemoteSyncSuspended, resumeRemoteSync } = await import("../bootstrap.ts");
const { getActiveSyncSessionId } = await import("../session-status.ts");
const { startSync } = await import("../start.ts");
const { notifyRemoteInvalidated } = await import("../status.ts");
const { activateStringViewRemoteSync } = await import("@/ui/app/remote/string-view-remote-sync.ts");
const clearLiveSyncChannels = seedLiveSyncChannels();

afterAll(() => {
  clearLiveSyncChannels();
  fakeSocketIo.restore();
});

const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const originalFetch = globalThis.fetch;

const broker: Broker = {
  read: () => ({ provider: "anthropic", model: "placeholder-model", permissionMode: "default" }),
  subscribe: () => () => {},
  dispatch: () => {},
};

interface RecordedRequest {
  method: string;
  pathname: string;
  atMs: number;
  body: unknown;
}

function makeSession(id: string, extraRecords: Session["records"] = []): Session {
  return {
    id,
    cwd: "/placeholder/project",
    records: [
      { type: "session_meta", remoteEnabled: true } as Session["records"][number],
      ...extraRecords,
    ],
    usageRecords: [],
  };
}

function userRecord(uuid: string, content: string): Session["records"][number] {
  return { type: "user_message", uuid, content } as Session["records"][number];
}

function installCountingFetch(
  clock: FakeSyncClock,
  respond: (req: RecordedRequest) => Response | Promise<Response>,
): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    const req: RecordedRequest = { method, pathname: url.pathname, atMs: clock.now(), body };
    requests.push(req);
    return respond(req);
  };
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
  return requests;
}

function okResponse(data: unknown = {}): Response {
  return Response.json({ status: "success", data, request_id: "req-ok" });
}

function errorResponse(
  status: number,
  errorCode: string,
  headers?: Record<string, string>,
): Response {
  return Response.json(
    { status: "error", error_code: errorCode, message: errorCode, request_id: "req-err" },
    { status, ...(headers ? { headers } : {}) },
  );
}

describe("A. sync run ownership across in-place session.id changes", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-ownership-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    _resetRegisterEnvironmentDedupeForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("never uploads the new session's records or writes the new session's anchor after session.id changes", async () => {
    const clock = new FakeSyncClock();
    const sessionA = crypto.randomUUID();
    const sessionB = crypto.randomUUID();
    const userId = currentUserId();
    if (!userId) throw new Error("expected signed-in test account");
    expect(bindSessionOwner(sessionB, userId)).toBe(true);
    persistSyncedAnchor(sessionB, "anchor-b");

    const session = makeSession(sessionA, [userRecord("a-1", "first message in A")]);
    let releaseUpload: ((res: Response) => void) | null = null;

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (req.method === "POST" && req.pathname === `/v1/sessions/${sessionA}/events`) {
        const payload = req.body as { events?: Array<{ type?: string }> };
        if (payload.events?.[0]?.type === "user_message") {
          return new Promise<Response>((resolve) => {
            releaseUpload = resolve;
          });
        }
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    await clock.flushMicrotasks();

    expect(releaseUpload).not.toBeNull();
    // Mutate session in place to session B with B's records while A's upload is in flight.
    session.id = sessionB;
    session.records = [
      { type: "session_meta", remoteEnabled: true } as Session["records"][number],
      userRecord("b-1", "message belonging to B"),
      userRecord("b-2", "second message belonging to B"),
    ];

    const finishUpload = releaseUpload as unknown as (res: Response) => void;
    finishUpload(okResponse({ inserted: 1 }));
    await clock.advanceBy(4_000);
    handle.stop();
    await clock.flushMicrotasks();

    const postsToB = requests.filter(
      (req) => req.method === "POST" && req.pathname === `/v1/sessions/${sessionB}/events`,
    );
    const userPostsToA = requests.filter((req) => {
      if (req.method !== "POST" || req.pathname !== `/v1/sessions/${sessionA}/events`) return false;
      const body = req.body as { events?: Array<{ type?: string }> };
      return body.events?.some((ev) => ev.type === "user_message") ?? false;
    });
    expect(postsToB).toHaveLength(0);
    expect(userPostsToA).toHaveLength(1);
    expect(loadSyncedAnchor(sessionB)).toBe("anchor-b");
    expect(loadSyncedAnchor(sessionA)).toBeNull();
  });

  test("stop() flushes remaining records only when the session is still its own", async () => {
    const clock = new FakeSyncClock();
    const sessionA = crypto.randomUUID();
    const sessionB = crypto.randomUUID();
    const session = makeSession(sessionA);

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    // Case 1: stop on the same session flushes remaining records.
    const handleSame = await startSync(ensureDevice(), session, broker, { clock });
    if (!handleSame) throw new Error("expected sync handle");
    await clock.flushMicrotasks();
    session.records.push(userRecord("a-flush-1", "pending before stop"));
    const userPostsBeforeSameStop = requests.filter((req) => {
      if (req.method !== "POST" || !req.pathname.endsWith("/events")) return false;
      const body = req.body as { events?: Array<{ type?: string }> };
      return body.events?.some((ev) => ev.type === "user_message") ?? false;
    }).length;
    expect(userPostsBeforeSameStop).toBe(0);

    handleSame.stop();
    await clock.flushMicrotasks();

    const userPostsAfterSameStop = requests.filter((req) => {
      if (req.method !== "POST" || req.pathname !== `/v1/sessions/${sessionA}/events`) return false;
      const body = req.body as { events?: Array<{ type?: string }> };
      return body.events?.some((ev) => ev.type === "user_message") ?? false;
    }).length;
    expect(userPostsAfterSameStop).toBe(1);

    // Case 2: stop after session.id switched does NOT flush.
    const handleSwitched = await startSync(ensureDevice(), session, broker, { clock });
    if (!handleSwitched) throw new Error("expected sync handle");
    await clock.flushMicrotasks();
    session.id = sessionB;
    session.records = [
      { type: "session_meta", remoteEnabled: true } as Session["records"][number],
      userRecord("b-unsent", "must not flush under A"),
    ];
    handleSwitched.stop();
    await clock.flushMicrotasks();

    const postsAfterSwitchStop = requests.filter((req) => {
      if (req.method !== "POST" || !req.pathname.endsWith("/events")) return false;
      const body = req.body as { events?: Array<{ type?: string }> };
      return body.events?.some((ev) => ev.type === "user_message") ?? false;
    });
    expect(postsAfterSwitchStop).toHaveLength(1);
    expect(loadSyncedAnchor(sessionB)).toBeNull();
  });

  test("a stopped run receiving a late 410 session_deleted leaves shared state and deletion markers untouched", async () => {
    const clock = new FakeSyncClock();
    const sessionA = crypto.randomUUID();
    const sessionB = crypto.randomUUID();
    const session = makeSession(sessionA);
    let releaseRead: ((res: Response) => void) | null = null;
    let holdNextGet = false;

    installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (
        req.method === "GET" &&
        req.pathname === `/v1/sessions/${sessionA}/events` &&
        holdNextGet
      ) {
        holdNextGet = false;
        return new Promise<Response>((resolve) => {
          releaseRead = resolve;
        });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handleA = await startSync(ensureDevice(), session, broker, { clock });
    if (!handleA) throw new Error("expected handle A");
    await clock.flushMicrotasks();

    holdNextGet = true;
    for (const socket of fakeSocketIo.sockets) {
      socket.serverEmit("events.appended", {
        session_id: sessionA,
        sender_device_id: "phone-1",
      });
    }
    await clock.flushMicrotasks();
    expect(releaseRead).not.toBeNull();

    session.id = sessionB;
    handleA.stop();
    const handleB = await startSync(ensureDevice(), session, broker, { clock });
    if (!handleB) throw new Error("expected handle B");
    await clock.flushMicrotasks();
    expect(getRemoteSyncStatus()).toBe("active");
    expect(getActiveSyncSessionId()).toBe(sessionB);

    const finishRead = releaseRead as unknown as (res: Response) => void;
    finishRead(errorResponse(410, "session_deleted"));
    await clock.flushMicrotasks();

    expect(getRemoteSyncStatus()).toBe("active");
    expect(getActiveSyncSessionId()).toBe(sessionB);
    expect(hasRemoteDeletionMarker(sessionA)).toBe(false);
    expect(hasRemoteDeletionMarker(sessionB)).toBe(false);
    expect(isRemoteSyncSuspended()).toBe(false);

    handleB.stop();
  });
});

describe("B. supervisor decides from its own state and backs off failed starts", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-supervisor-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    _resetRegisterEnvironmentDedupeForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("starts a run even when shared sync status already reads connecting", async () => {
    const clock = new FakeSyncClock();
    const session = makeSession(crypto.randomUUID());
    setRemoteSyncStatus("connecting");

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const deactivate = activateStringViewRemoteSync({
      session,
      broker,
      clock,
    } as unknown as Parameters<typeof activateStringViewRemoteSync>[0]);

    try {
      await clock.flushMicrotasks();
      expect(getRemoteSyncStatus()).toBe("active");
      expect(
        requests.filter((req) => req.method === "POST" && req.pathname === "/v1/environments"),
      ).toHaveLength(1);
      expect(
        requests.filter((req) => req.method === "POST" && req.pathname === "/v1/sessions"),
      ).toHaveLength(1);
    } finally {
      deactivate();
    }
  });

  test("backs off failed starts 2, 4, 8, 16, 32, 60s with jitter and resets after success", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    let failEnv = true;

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        if (failEnv) return errorResponse(503, "internal");
        return okResponse({ environment_id: ensureDevice().id });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const deactivate = activateStringViewRemoteSync({
      session,
      broker,
      clock,
    } as unknown as Parameters<typeof activateStringViewRemoteSync>[0]);

    try {
      await clock.flushMicrotasks();
      const envTimes = () =>
        requests
          .filter((req) => req.method === "POST" && req.pathname === "/v1/environments")
          .map((req) => req.atMs - 1_000_000);

      expect(envTimes()).toEqual([0]);
      expect(getRemoteSyncStatus()).toBe("connecting");
      expect(getRemoteSyncRetryAt()).toBe(1_002_000);

      // Advance through 2, 4, 8, 16, 32, 60, 60s (total 182s).
      await clock.advanceBy(182_000);
      expect(envTimes()).toEqual([0, 2_000, 6_000, 14_000, 30_000, 62_000, 122_000, 182_000]);
      expect(isRemoteSyncSuspended()).toBe(false);

      // Verify jitter applies on the next scheduled retry and stays capped at 60s.
      clock.setRandom(() => 0);
      await clock.advanceBy(108_000);
      // 182_000 already scheduled 242_000; failure at 242_000 with random=0 schedules +48_000 => 290_000.
      expect(envTimes()).toContain(290_000);

      // Recover and verify backoff resets to 2s on a subsequent failure.
      clock.setRandom(() => 0.5);
      failEnv = false;
      await clock.advanceBy(60_000);
      expect(getRemoteSyncStatus()).toBe("active");

      // Switch to a new session while failing again: backoff starts back at 2s.
      failEnv = true;
      session.id = crypto.randomUUID();
      notifyRemoteInvalidated();
      await clock.flushMicrotasks();
      const countAtSwitch = envTimes().length;
      const timeAtSwitch = clock.now();
      expect(getRemoteSyncRetryAt()).toBe(timeAtSwitch + 2_000);
      await clock.advanceBy(2_000);
      expect(envTimes().length).toBe(countAtSwitch + 1);
    } finally {
      deactivate();
    }
  });

  test("retries at once on user toggle, account notice, or session switch", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return errorResponse(503, "internal");
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const deactivate = activateStringViewRemoteSync({
      session,
      broker,
      clock,
    } as unknown as Parameters<typeof activateStringViewRemoteSync>[0]);

    try {
      await clock.flushMicrotasks();
      const envCount = () =>
        requests.filter((req) => req.method === "POST" && req.pathname === "/v1/environments")
          .length;

      // Advance to an 8s backoff window (after 0, 2s, 6s failures -> next would be at 14s).
      await clock.advanceBy(6_000);
      expect(envCount()).toBe(3);
      expect(getRemoteSyncRetryAt()).toBe(1_014_000);

      // 1. Account/pairing notice retries immediately without waiting 8s.
      await clock.advanceBy(500);
      notifyRemoteInvalidated();
      await clock.flushMicrotasks();
      expect(envCount()).toBe(4);

      // Push into 4s backoff, then toggle remote off and back on: retries immediately.
      await clock.advanceBy(2_000);
      expect(envCount()).toBe(5);
      expect(getRemoteSyncRetryAt()).toBe(clock.now() + 4_000);
      setRemoteEnabled(false);
      await clock.flushMicrotasks();
      setRemoteEnabled(true);
      await clock.flushMicrotasks();
      expect(envCount()).toBe(6);

      // Push into 4s backoff, then switch session.id in place: retries on the next poll (1.5s < 4s).
      await clock.advanceBy(2_000);
      expect(envCount()).toBe(7);
      expect(getRemoteSyncRetryAt()).toBe(clock.now() + 4_000);
      session.id = crypto.randomUUID();
      await clock.advanceBy(1_500);
      expect(envCount()).toBe(8);
    } finally {
      deactivate();
    }
  });
});
