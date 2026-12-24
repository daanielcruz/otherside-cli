import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFakeSocketIo } from "@/backend/shared/__tests__/fake-socket.ts";
import { signInTestAccount } from "@/backend/shared/__tests__/local-trust.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { _resetRegisterEnvironmentDedupeForTests } from "@/backend/shared/api.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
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
const { isRemoteSyncSuspended, resumeRemoteSync } = await import("../bootstrap.ts");
const { startSync } = await import("../start.ts");
// The sync modules load again under the fake socket; read the anchor through the copy they write to.
const { loadSyncedAnchor } = await import("@/backend/shared/session-crypto.ts");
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

function isUserMessagePost(req: RecordedRequest): boolean {
  if (req.method !== "POST" || !req.pathname.endsWith("/events")) return false;
  const body = req.body as { events?: Array<{ type?: string }> } | undefined;
  return body?.events?.some((ev) => ev.type === "user_message") ?? false;
}

function postedCounters(req: RecordedRequest): number[] {
  const body = req.body as { events?: Array<{ counter?: number }> } | undefined;
  return (body?.events ?? [])
    .map((ev) => ev.counter)
    .filter((c): c is number => typeof c === "number");
}

describe("C. failures by meaning and retry policies", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-failures-"));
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

  test("passing registration failures never suspend, respect Retry-After, keep status connecting, and recover", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    let registerCalls = 0;

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (req.method === "POST" && req.pathname === "/v1/sessions") {
        registerCalls += 1;
        if (registerCalls === 1) throw new Error("network down");
        if (registerCalls === 2) return errorResponse(503, "internal");
        if (registerCalls === 3) return errorResponse(429, "rate_limited", { "retry-after": "12" });
        if (registerCalls === 4) return errorResponse(409, "conflict");
        if (registerCalls === 5) throw new DOMException("timed out", "TimeoutError");
        return okResponse({});
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const regTimes = () =>
        requests
          .filter((req) => req.method === "POST" && req.pathname === "/v1/sessions")
          .map((req) => req.atMs - 1_000_000);

      // Attempt 1 failed at t=0 -> 2s backoff.
      expect(regTimes()).toEqual([0]);
      expect(getRemoteSyncStatus()).toBe("connecting");
      expect(getRemoteSyncRetryAt()).toBe(1_002_000);
      expect(isRemoteSyncSuspended()).toBe(false);

      // Attempt 2 at t=2s (503) -> 4s backoff (t=6s).
      await clock.advanceBy(2_000);
      expect(regTimes()).toEqual([0, 2_000]);
      expect(getRemoteSyncRetryAt()).toBe(1_006_000);

      // Attempt 3 at t=6s (429 Retry-After: 12s > 8s backoff) -> scheduled at t=18s.
      await clock.advanceBy(4_000);
      expect(regTimes()).toEqual([0, 2_000, 6_000]);
      expect(getRemoteSyncRetryAt()).toBe(1_018_000);

      // At t=14s (8s after 6s) it must still wait for Retry-After.
      await clock.advanceBy(8_000);
      expect(regTimes()).toEqual([0, 2_000, 6_000]);

      // Attempt 4 at t=18s (409 conflict) -> 16s backoff (t=34s).
      await clock.advanceBy(4_000);
      expect(regTimes()).toEqual([0, 2_000, 6_000, 18_000]);
      expect(getRemoteSyncRetryAt()).toBe(1_034_000);
      expect(isRemoteSyncSuspended()).toBe(false);

      // Attempt 5 at t=34s (timeout) -> 32s backoff (t=66s).
      await clock.advanceBy(16_000);
      expect(regTimes()).toEqual([0, 2_000, 6_000, 18_000, 34_000]);
      expect(isRemoteSyncSuspended()).toBe(false);
      expect(getRemoteSyncStatus()).toBe("connecting");

      // Attempt 6 at t=66s succeeds -> status active, retryAt cleared.
      await clock.advanceBy(32_000);
      expect(regTimes()).toEqual([0, 2_000, 6_000, 18_000, 34_000, 66_000]);
      expect(getRemoteSyncStatus()).toBe("active");
      expect(getRemoteSyncRetryAt()).toBeNull();
    } finally {
      handle.stop();
    }
  });

  test("409 conflict on event upload retries the same rows at 0.5, 1, 2, 4s without registering again", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID(), [
      userRecord("u-1", "first"),
      userRecord("u-2", "second"),
    ]);
    let uploadAttempts = 0;

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (isUserMessagePost(req)) {
        uploadAttempts += 1;
        if (uploadAttempts <= 4) return errorResponse(409, "conflict");
        return okResponse({ inserted: 2 });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const uploadReqs = () => requests.filter(isUserMessagePost);
      const registerReqs = () =>
        requests.filter((req) => req.method === "POST" && req.pathname === "/v1/sessions");

      expect(registerReqs()).toHaveLength(1);
      expect(uploadReqs().map((req) => req.atMs - 1_000_000)).toEqual([0]);
      expect(getRemoteSyncStatus()).toBe("active");
      expect(isRemoteSyncSuspended()).toBe(false);

      // 0.5s + 1s + 2s + 4s = 7.5s total to reach the 5th attempt.
      await clock.advanceBy(7_500);
      const uploads = uploadReqs();
      expect(uploads.map((req) => req.atMs - 1_000_000)).toEqual([0, 500, 1_500, 3_500, 7_500]);
      // Exact same claimed counters on every retry.
      const firstCounters = postedCounters(uploads[0]!);
      expect(firstCounters).toHaveLength(2);
      for (const req of uploads) {
        expect(postedCounters(req)).toEqual(firstCounters);
      }
      // Never registered again, never suspended, stayed active.
      expect(registerReqs()).toHaveLength(1);
      expect(isRemoteSyncSuspended()).toBe(false);
      expect(getRemoteSyncStatus()).toBe("active");
      expect(loadSyncedAnchor(session.id)).toBe("u-2");
    } finally {
      handle.stop();
    }
  });

  test("session_not_live registers again without wiping the anchor; not_found reseeds and registers again", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID(), [userRecord("u-1", "already synced")]);
    let failMode: "none" | "session_not_live" | "not_found" = "none";

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (isUserMessagePost(req) && failMode !== "none") {
        const mode = failMode;
        failMode = "none";
        return mode === "session_not_live"
          ? errorResponse(409, "session_not_live")
          : errorResponse(404, "not_found");
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      expect(loadSyncedAnchor(session.id)).toBe("u-1");
      const registerCount = () =>
        requests.filter((req) => req.method === "POST" && req.pathname === "/v1/sessions").length;
      expect(registerCount()).toBe(1);

      // session_not_live re-registers without wiping anchor u-1, so u-1 is not resent.
      failMode = "session_not_live";
      session.records.push(userRecord("u-2", "after idle"));
      await clock.advanceBy(2_000);
      expect(registerCount()).toBe(2);
      expect(loadSyncedAnchor(session.id)).toBe("u-2");
      const lastUploadAfterNotLive = requests.filter(isUserMessagePost).at(-1);
      expect(postedCounters(lastUploadAfterNotLive!)).toHaveLength(1);

      // not_found reseeds (wipes anchor) and re-registers, re-uploading all 3 records.
      failMode = "not_found";
      session.records.push(userRecord("u-3", "after purge"));
      await clock.advanceBy(2_000);
      expect(registerCount()).toBe(3);
      expect(loadSyncedAnchor(session.id)).toBe("u-3");
      const lastUploadAfterNotFound = requests.filter(isUserMessagePost).at(-1);
      expect(postedCounters(lastUploadAfterNotFound!)).toHaveLength(3);
    } finally {
      handle.stop();
    }
  });

  test("429 on event upload keeps status active, respects Retry-After, and delivers without suspending", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID(), [userRecord("u-1", "hello")]);
    let uploadAttempts = 0;

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (isUserMessagePost(req)) {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          return errorResponse(429, "rate_limited", { "retry-after": "15" });
        }
        return okResponse({ inserted: 1 });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      expect(requests.filter(isUserMessagePost)).toHaveLength(1);
      expect(getRemoteSyncStatus()).toBe("active");

      // Advance 14s (7 ticks of the 2s local timer): must NOT retry early.
      await clock.advanceBy(14_000);
      expect(requests.filter(isUserMessagePost)).toHaveLength(1);
      expect(getRemoteSyncStatus()).toBe("active");

      // At 15s it retries and delivers.
      await clock.advanceBy(1_000);
      expect(requests.filter(isUserMessagePost)).toHaveLength(2);
      expect(loadSyncedAnchor(session.id)).toBe("u-1");
      expect(isRemoteSyncSuspended()).toBe(false);
    } finally {
      handle.stop();
    }
  });

  test("registration refused with 403 while the token is valid suspends after three in a row", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (req.method === "GET" && req.pathname === "/v1/environments") {
        return okResponse([]);
      }
      if (req.method === "POST" && req.pathname === "/v1/sessions") {
        return errorResponse(403, "forbidden");
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const registerCount = () =>
        requests.filter((req) => req.method === "POST" && req.pathname === "/v1/sessions").length;

      // 1st 403 at t=0 -> not suspended yet.
      expect(registerCount()).toBe(1);
      expect(isRemoteSyncSuspended()).toBe(false);
      expect(getRemoteSyncStatus()).toBe("connecting");

      // 2nd 403 at t=2s -> not suspended yet.
      await clock.advanceBy(2_000);
      expect(registerCount()).toBe(2);
      expect(isRemoteSyncSuspended()).toBe(false);

      // 3rd 403 at t=6s -> suspended, disconnected, and no further retries.
      await clock.advanceBy(4_000);
      expect(registerCount()).toBe(3);
      expect(isRemoteSyncSuspended()).toBe(true);
      expect(getRemoteSyncStatus()).toBe("disconnected");

      await clock.advanceBy(60_000);
      expect(registerCount()).toBe(3);
    } finally {
      handle.stop();
    }
  });
});

describe("F. writing runs on a 2s local timer apart from reading", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-writing-"));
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

  test("sends zero requests when nothing is new and uploads on the next 2s tick without reading", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: ensureDevice().id });
      }
      if (req.method === "PATCH") {
        return okResponse({ companion_online: false });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(ensureDevice(), session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const baseline = requests.length;

      // 40 seconds (20 local write ticks, before 45s heartbeat and 60s read safety net): 0 HTTP requests.
      await clock.advanceBy(40_000);
      expect(requests.slice(baseline)).toHaveLength(0);

      // Append a local record: uploaded at the next 2s tick with zero GET /events.
      session.records.push(userRecord("local-1", "typed in terminal"));
      await clock.advanceBy(2_000);
      const afterAppend = requests.slice(baseline);
      expect(afterAppend).toHaveLength(1);
      expect(afterAppend[0]?.method).toBe("POST");
      expect(afterAppend[0]?.pathname).toBe(`/v1/sessions/${session.id}/events`);
      expect(loadSyncedAnchor(session.id)).toBe("local-1");
    } finally {
      handle.stop();
    }
  });
});
