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
import { encryptEvent, generateDeviceKeyPair } from "@/backend/shared/e2ee.ts";
import {
  bindSessionOwner,
  ensureSessionKey,
  type RatchetCacheEntry,
  ratchetKeyFor,
} from "@/backend/shared/session-crypto.ts";
import {
  _resetBackgroundTaskProviderForTests,
  registerBackgroundTaskProvider,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";
import {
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
} from "@/kernel/storage/provider-usage.ts";
import { readSnapshot, remoteLabel } from "@/ui/panels/account/data.ts";
import { Color } from "@/ui/theme/theme.ts";
import { FakeSyncClock } from "./fake-clock.ts";

let usageFetchCount = 0;

function isRegistered(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch {
    return false;
  }
}

function seedChannels(): () => void {
  const resets: Array<() => void> = [];
  if (!isRegistered(catalogModels)) {
    registerModelCatalogProvider({
      catalogModels: () => [],
      findCatalogModel: () => undefined,
      catalogProviderConfig: () => undefined,
    });
    resets.push(_resetModelCatalogProviderForTests);
  }
  registerProviderUsageProvider({
    latestContextUsageSnapshotFromSessionRecords: () => ({
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      contextTokens: 150,
    }),
    usageByProviderFromRecords: () => ({}),
    fetchUsageSnapshot: async () => {
      usageFetchCount += 1;
      return emptyUsageSnapshot();
    },
  });
  resets.push(_resetProviderUsageProviderForTests);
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
const { savePeer } = await import("@/backend/app/peers.ts");
const { setRemoteEnabled } = await import("@/backend/app/session/state.ts");
const { resumeRemoteSync } = await import("../bootstrap.ts");
const { _resetExcludeSenderSupportForTests, NIL_UUID } = await import("../rails/incoming.ts");
const { buildPresenceBroadcast } = await import("../rails/presence.ts");
const { startSync } = await import("../start.ts");
const clearChannels = seedChannels();

afterAll(() => {
  clearChannels();
  fakeSocketIo.restore();
});

const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ENC = new TextEncoder();
const originalFetch = globalThis.fetch;

const broker: Broker = {
  read: () => ({ provider: "anthropic", model: "placeholder-model", permissionMode: "default" }),
  subscribe: () => () => {},
  dispatch: () => {},
};

interface RecordedRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  atMs: number;
  body: unknown;
}

function makeSession(id: string): Session {
  return {
    id,
    cwd: "/placeholder/project",
    records: [{ type: "session_meta", remoteEnabled: true } as Session["records"][number]],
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
    const req: RecordedRequest = {
      method,
      pathname: url.pathname,
      searchParams: url.searchParams,
      atMs: clock.now(),
      body,
    };
    requests.push(req);
    return respond(req);
  };
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
  return requests;
}

function okResponse(data: unknown = {}): Response {
  return Response.json({ status: "success", data, request_id: "req-ok" });
}

function errorResponse(status: number, errorCode: string): Response {
  return Response.json(
    { status: "error", error_code: errorCode, message: errorCode, request_id: "req-err" },
    { status },
  );
}

function makeCompanionEventRow(args: {
  id: string;
  sessionId: string;
  senderDeviceId: string;
  sessionKey: Uint8Array;
  ratchet: Map<string, RatchetCacheEntry>;
  counter: number;
  text: string;
  ts: string;
}): Record<string, unknown> {
  const ratchetKey = ratchetKeyFor(
    args.ratchet,
    args.sessionKey,
    args.senderDeviceId,
    args.counter,
  );
  const payload = encryptEvent({
    ratchetKey,
    sessionId: args.sessionId,
    eventType: "user_message",
    senderDeviceId: args.senderDeviceId,
    counter: args.counter,
    plaintext: ENC.encode(JSON.stringify({ text: args.text })),
  });
  return {
    id: args.id,
    session_id: args.sessionId,
    sender_device_id: args.senderDeviceId,
    type: "user_message",
    payload,
    counter: args.counter,
    ts: args.ts,
  };
}

function broadcastEventNames(sinceIndex = 0): string[] {
  return fakeSocketIo.sockets
    .flatMap((socket) => socket.emitted)
    .slice(sinceIndex)
    .filter((emit) => emit.event === "broadcast")
    .map((emit) => (emit.payload as { event?: string }).event ?? "");
}

function totalEmitted(): number {
  return fakeSocketIo.sockets.reduce((sum, socket) => sum + socket.emitted.length, 0);
}

describe("E. reading: cursors, 5s overlap, 400 fallback, pagination, room triggers and retries", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    usageFetchCount = 0;
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-reading-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    fakeSocketIo.ackHandler = undefined;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("first read asks newest 100 excluding self; later reads use 5s overlap with nil UUID and dedupe repeats", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    const userId = currentUserId();
    if (!userId) throw new Error("expected signed-in test account");
    expect(bindSessionOwner(session.id, userId)).toBe(true);
    const sessionKey = ensureSessionKey(session.id);
    const phoneId = crypto.randomUUID();
    const senderRatchet = new Map<string, RatchetCacheEntry>();

    const row1 = makeCompanionEventRow({
      id: "11111111-1111-4111-8111-111111111111",
      sessionId: session.id,
      senderDeviceId: phoneId,
      sessionKey,
      ratchet: senderRatchet,
      counter: 1,
      text: "first from phone",
      ts: "2026-07-21T12:00:05.000Z",
    });
    const row2 = makeCompanionEventRow({
      id: "22222222-2222-4222-8222-222222222222",
      sessionId: session.id,
      senderDeviceId: phoneId,
      sessionKey,
      ratchet: senderRatchet,
      counter: 2,
      text: "second from phone",
      ts: "2026-07-21T12:00:10.000Z",
    });
    // Lands slightly out of order (10ms before row2's timestamp).
    const outOfOrderRow = makeCompanionEventRow({
      id: "33333333-3333-4333-8333-333333333333",
      sessionId: session.id,
      senderDeviceId: phoneId,
      sessionKey,
      ratchet: senderRatchet,
      counter: 3,
      text: "slightly out of order",
      ts: "2026-07-21T12:00:09.990Z",
    });

    let getCount = 0;
    const received: string[] = [];

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`) {
        getCount += 1;
        // First read (no after): newest first.
        if (getCount === 1) return okResponse([row2, row1]);
        // Second read (with after): oldest first, including repeat of row2 plus outOfOrderRow.
        return okResponse([outOfOrderRow, row2]);
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, {
      clock,
      onIncomingMessage: (text) => received.push(text),
    });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const eventGets = () =>
        requests.filter(
          (req) => req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`,
        );

      expect(eventGets()).toHaveLength(1);
      expect(eventGets()[0]?.searchParams.get("limit")).toBe("100");
      expect(eventGets()[0]?.searchParams.get("exclude_sender_device_id")).toBe(device.id);
      expect(eventGets()[0]?.searchParams.get("after_ts")).toBeNull();
      expect(eventGets()[0]?.searchParams.get("after_id")).toBeNull();
      expect(received).toEqual(["first from phone", "second from phone"]);

      // Wake up from another device to trigger the second read.
      fakeSocketIo.sockets[0]?.serverEmit("events.appended", {
        session_id: session.id,
        sender_device_id: phoneId,
      });
      await clock.flushMicrotasks();

      expect(eventGets()).toHaveLength(2);
      // 12:00:10.000Z minus 5s overlap = 12:00:05.000Z with nil UUID.
      expect(eventGets()[1]?.searchParams.get("after_ts")).toBe("2026-07-21T12:00:05.000Z");
      expect(eventGets()[1]?.searchParams.get("after_id")).toBe(NIL_UUID);
      expect(eventGets()[1]?.searchParams.get("exclude_sender_device_id")).toBe(device.id);
      // Out-of-order row delivered; repeated row2 dropped by processed set.
      expect(received).toEqual(["first from phone", "second from phone", "slightly out of order"]);
    } finally {
      handle.stop();
    }
  });

  test("drops exclude_sender_device_id for the rest of the process after HTTP 400 validation_failed", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`) {
        if (req.searchParams.has("exclude_sender_device_id")) {
          return errorResponse(400, "validation_failed");
        }
        return okResponse([]);
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const eventGets = () =>
        requests.filter(
          (req) => req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`,
        );

      // First read: 1 rejected with exclude_sender_device_id + 1 immediate fallback without it.
      expect(eventGets()).toHaveLength(2);
      expect(eventGets()[0]?.searchParams.has("exclude_sender_device_id")).toBe(true);
      expect(eventGets()[1]?.searchParams.has("exclude_sender_device_id")).toBe(false);

      // Next safety-net read at 60s omits exclude_sender_device_id directly (1 request, not 2).
      await clock.advanceBy(60_000);
      expect(eventGets()).toHaveLength(3);
      expect(eventGets()[2]?.searchParams.has("exclude_sender_device_id")).toBe(false);
    } finally {
      handle.stop();
    }
  });

  test("a full page on a later read paginates immediately until a partial page", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    const userId = currentUserId();
    if (!userId) throw new Error("expected signed-in test account");
    expect(bindSessionOwner(session.id, userId)).toBe(true);
    const sessionKey = ensureSessionKey(session.id);
    const phoneId = crypto.randomUUID();
    const senderRatchet = new Map<string, RatchetCacheEntry>();

    const seedRow = makeCompanionEventRow({
      id: "00000000-0000-4000-8000-000000000001",
      sessionId: session.id,
      senderDeviceId: phoneId,
      sessionKey,
      ratchet: senderRatchet,
      counter: 1,
      text: "seed",
      ts: "2026-07-21T12:00:00.000Z",
    });

    const allLaterRows = Array.from({ length: 120 }, (_, i) =>
      makeCompanionEventRow({
        id: `00000000-0000-4000-8000-${String(i + 2).padStart(12, "0")}`,
        sessionId: session.id,
        senderDeviceId: phoneId,
        sessionKey,
        ratchet: senderRatchet,
        counter: i + 2,
        text: `msg-${i + 2}`,
        ts: new Date(Date.parse("2026-07-21T12:00:01.000Z") + i * 10).toISOString(),
      }),
    );

    let getCount = 0;
    const received: string[] = [];
    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`) {
        getCount += 1;
        if (getCount === 1) return okResponse([seedRow]);
        if (getCount === 2) return okResponse(allLaterRows.slice(0, 100));
        return okResponse(allLaterRows.slice(100));
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, {
      clock,
      onIncomingMessage: (text) => received.push(text),
    });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      expect(received).toHaveLength(1);

      fakeSocketIo.sockets[0]?.serverEmit("events.appended", {
        session_id: session.id,
        sender_device_id: phoneId,
      });
      await clock.flushMicrotasks();

      const eventGets = requests.filter(
        (req) => req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`,
      );
      // 1 initial + 2 paginated pages (100 rows + 20 rows).
      expect(eventGets).toHaveLength(3);
      expect(eventGets[2]?.searchParams.get("after_id")).toBe(allLaterRows[99]?.id as string);
      expect(received).toHaveLength(121);
    } finally {
      handle.stop();
    }
  });

  test("ignores own events.appended, reads on foreign events.appended and reconnect, and switches safety net 60s/5s with room-join backoff", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    let eventRoomJoins = 0;
    const eventRoomJoinTimes: number[] = [];

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "PATCH") return okResponse({ companion_online: false });
      return okResponse(req.method === "GET" ? [] : {});
    });

    // Fail the first 3 joins of session:<id>:events; let user:*:env succeed.
    fakeSocketIo.ackHandler = (event, payload) => {
      if (event === "join" && payload === `session:${session.id}:events`) {
        eventRoomJoins += 1;
        eventRoomJoinTimes.push(clock.now() - 1_000_000);
        if (eventRoomJoins <= 3) return { ok: false, error: "room_unavailable" };
      }
      return { ok: true };
    };

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");

    try {
      await clock.flushMicrotasks();
      const eventGetTimes = () =>
        requests
          .filter(
            (req) => req.method === "GET" && req.pathname === `/v1/sessions/${session.id}/events`,
          )
          .map((req) => req.atMs - 1_000_000);

      // At t=0: 1st join failed -> unjoined safety net = 5s; retry joins at 2s, 6s, 14s.
      expect(eventRoomJoinTimes).toEqual([0]);
      expect(eventGetTimes()).toEqual([0]);

      // Advance 14s:
      // - unjoined safety net fires at 5s and 10s
      // - join retries at 2s (fail), 6s (fail), 14s (succeeds! triggers catch-up read and switches safety net to 60s!)
      await clock.advanceBy(14_000);
      expect(eventRoomJoinTimes).toEqual([0, 2_000, 6_000, 14_000]);
      expect(eventGetTimes()).toEqual([0, 5_000, 10_000, 14_000]);

      // Own events.appended: 0 GET requests!
      const getsBeforeSelf = eventGetTimes().length;
      fakeSocketIo.sockets[0]?.serverEmit("events.appended", {
        session_id: session.id,
        sender_device_id: device.id,
      });
      await clock.flushMicrotasks();
      expect(eventGetTimes()).toHaveLength(getsBeforeSelf);

      // Foreign events.appended: 1 GET request!
      fakeSocketIo.sockets[0]?.serverEmit("events.appended", {
        session_id: session.id,
        sender_device_id: "phone-device-99",
      });
      await clock.flushMicrotasks();
      expect(eventGetTimes()).toHaveLength(getsBeforeSelf + 1);

      // Joined safety net is 60s (59s after t=14s -> no safety net read yet; at +60s -> 1 read).
      const getsBeforeJoinedWait = eventGetTimes().length;
      await clock.advanceBy(59_000);
      expect(eventGetTimes()).toHaveLength(getsBeforeJoinedWait);
      await clock.advanceBy(1_000);
      expect(eventGetTimes()).toHaveLength(getsBeforeJoinedWait + 1);

      // Socket disconnect -> switches back to 5s safety net; reconnect -> 1 catch-up read + 60s again.
      const getsBeforeDisconnect = eventGetTimes().length;
      fakeSocketIo.sockets[0]?.disconnect();
      await clock.advanceBy(10_000);
      expect(eventGetTimes()).toHaveLength(getsBeforeDisconnect + 2);

      const getsBeforeReconnect = eventGetTimes().length;
      fakeSocketIo.sockets[0]?.connect();
      await clock.flushMicrotasks();
      expect(eventGetTimes()).toHaveLength(getsBeforeReconnect + 1);
    } finally {
      handle.stop();
    }
  });
});

describe("G. heartbeat: 45s PATCH alone, 404 re-registers, companion_online gates snapshots", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    usageFetchCount = 0;
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-heartbeat-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    fakeSocketIo.ackHandler = undefined;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("sends one PATCH every 45s with zero session GETs and re-registers on 404", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    let patchCount = 0;

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "PATCH" && req.pathname === `/v1/sessions/${session.id}`) {
        patchCount += 1;
        if (patchCount === 2) return errorResponse(404, "not_found");
        return okResponse({ companion_online: false });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      await clock.advanceBy(135_000);

      const sessionGets = requests.filter(
        (req) => req.method === "GET" && req.pathname === `/v1/sessions/${session.id}`,
      );
      const patchTimes = requests
        .filter((req) => req.method === "PATCH" && req.pathname === `/v1/sessions/${session.id}`)
        .map((req) => req.atMs - 1_000_000);
      const sessionPosts = requests.filter(
        (req) => req.method === "POST" && req.pathname === "/v1/sessions",
      );

      expect(sessionGets).toHaveLength(0);
      expect(patchTimes).toEqual([45_000, 90_000, 135_000]);
      // 1 initial registration + 1 re-registration after the 404 PATCH at 90s.
      expect(sessionPosts).toHaveLength(2);
    } finally {
      handle.stop();
    }
  });

  test("pauses stats, quota, and models while companion_online is false and flushes all three when online or phone announces", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    let serverCompanionOnline: boolean | undefined = false;

    installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "PATCH" && req.pathname === `/v1/sessions/${session.id}`) {
        return okResponse(
          serverCompanionOnline === undefined ? {} : { companion_online: serverCompanionOnline },
        );
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      // Reset counters after startup broadcasts.
      usageFetchCount = 0;
      const emitStart = totalEmitted();

      // 3 minutes with companion_online: false -> 0 usage fetches, 0 stats/quota/models broadcasts!
      await clock.advanceBy(180_000);
      expect(usageFetchCount).toBe(0);
      expect(broadcastEventNames(emitStart)).toEqual([]);

      // companion_online turns true at the 225s PATCH -> sends all three immediately!
      serverCompanionOnline = true;
      const emitBeforeOnline = totalEmitted();
      await clock.advanceBy(45_000);
      const onTurnOnline = broadcastEventNames(emitBeforeOnline);
      expect(onTurnOnline).toContain("session_stats");
      expect(onTurnOnline).toContain("provider_quota");
      expect(onTurnOnline).toContain("available_models");
      expect(usageFetchCount).toBe(1);

      // Go back offline at 270s PATCH, then announce phone presence over env channel -> all three sent at once!
      serverCompanionOnline = false;
      await clock.advanceBy(45_000);
      usageFetchCount = 0;
      const emitBeforePresence = totalEmitted();

      const phoneKeypair = generateDeviceKeyPair();
      const phoneId = crypto.randomUUID();
      const userId = currentUserId();
      if (!userId) throw new Error("expected signed-in test account");
      savePeer({
        deviceId: phoneId,
        userId,
        label: "Phone",
        kind: "app",
        pub: phoneKeypair.pub,
        verifiedAt: new Date().toISOString(),
      });
      const presenceFrame = buildPresenceBroadcast({
        kind: "app",
        online: true,
        recipients: [{ deviceId: device.id, pub: device.pub }],
        senderPriv: phoneKeypair.priv,
        senderDeviceId: phoneId,
        salt: new Uint8Array(32).fill(3),
      });
      fakeSocketIo.sockets[0]?.serverEmit(presenceFrame.event, presenceFrame.payload);
      await clock.flushMicrotasks();

      const onPresence = broadcastEventNames(emitBeforePresence);
      expect(onPresence).toContain("session_stats");
      expect(onPresence).toContain("provider_quota");
      expect(onPresence).toContain("available_models");
      expect(usageFetchCount).toBe(1);
    } finally {
      handle.stop();
    }
  });

  test("treats absent companion_online from an older server as open", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();

    installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "PATCH") return okResponse({});
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      usageFetchCount = 0;
      const emitStart = totalEmitted();

      await clock.advanceBy(60_000);
      const events = broadcastEventNames(emitStart);
      expect(usageFetchCount).toBe(1);
      expect(events).toContain("session_stats");
      expect(events).toContain("provider_quota");
      expect(events).toContain("available_models");
    } finally {
      handle.stop();
    }
  });
});

describe("H. /remote status transitions live across retries", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    usageFetchCount = 0;
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-remote-label-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
    setRemoteEnabled(true);
  });

  afterEach(() => {
    setRemoteEnabled(false);
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("reads retrying in Ns in connecting colour while waiting and connecting... while attempting", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    let regCalls = 0;
    let releaseAttempt: ((res: Response) => void) | null = null;

    installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "POST" && req.pathname === "/v1/sessions") {
        regCalls += 1;
        if (regCalls <= 3) return errorResponse(503, "internal");
        return new Promise<Response>((resolve) => {
          releaseAttempt = resolve;
        });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      expect(remoteLabel(readSnapshot(), clock.now())).toEqual({
        label: "retrying in 2s",
        color: Color.warning,
      });

      await clock.advanceBy(2_000);
      expect(remoteLabel(readSnapshot(), clock.now())).toEqual({
        label: "retrying in 4s",
        color: Color.warning,
      });

      await clock.advanceBy(4_000);
      expect(remoteLabel(readSnapshot(), clock.now())).toEqual({
        label: "retrying in 8s",
        color: Color.warning,
      });

      // Mid-countdown at +3s: 5s left.
      await clock.advanceBy(3_000);
      expect(remoteLabel(readSnapshot(), clock.now())).toEqual({
        label: "retrying in 5s",
        color: Color.warning,
      });

      // Attempt 4 starts at +5s and is held in flight -> reads connecting... in same colour.
      await clock.advanceBy(5_000);
      expect(releaseAttempt).not.toBeNull();
      expect(remoteLabel(readSnapshot(), clock.now())).toEqual({
        label: "connecting...",
        color: Color.warning,
      });

      // Attempt 4 succeeds -> reads active in success colour.
      const finish = releaseAttempt as unknown as (res: Response) => void;
      finish(okResponse({}));
      await clock.flushMicrotasks();
      expect(remoteLabel(readSnapshot(), clock.now())).toEqual({
        label: "active",
        color: Color.success,
      });
    } finally {
      handle.stop();
    }
  });
});

describe("exact request budgets over ten idle minutes and one active minute", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    usageFetchCount = 0;
    fakeSocketIo.sockets.length = 0;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    home = mkdtempSync(join(tmpdir(), "sync-budget-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    fakeSocketIo.ackHandler = undefined;
    _resetRegisterEnvironmentDedupeForTests();
    _resetExcludeSenderSupportForTests();
    resumeRemoteSync();
    setRemoteSyncRetryAt(null);
    setRemoteSyncStatus("disconnected");
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("ten idle minutes send exactly 10 GET /events, 13 PATCH /sessions, and 0 other requests or usage fetches", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "PATCH" && req.pathname === `/v1/sessions/${session.id}`) {
        return okResponse({ companion_online: false });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      expect(getRemoteSyncStatus()).toBe("active");

      const baseline = requests.length;
      usageFetchCount = 0;
      const emitBaseline = totalEmitted();

      await clock.advanceBy(10 * 60_000);

      const idleRequests = requests.slice(baseline);
      const countsByKind: Record<string, number> = {};
      for (const req of idleRequests) {
        const key = `${req.method} ${req.pathname.replace(session.id, ":id")}`;
        countsByKind[key] = (countsByKind[key] ?? 0) + 1;
      }

      expect(countsByKind).toEqual({
        "GET /v1/sessions/:id/events": 10,
        "PATCH /v1/sessions/:id": 13,
      });
      expect(idleRequests).toHaveLength(23);
      expect(usageFetchCount).toBe(0);
      expect(broadcastEventNames(emitBaseline)).toEqual([]);
    } finally {
      handle.stop();
    }
  });

  test("one active minute with 6 local messages and 2 companion messages sends 10 cortex requests and 1 usage fetch", async () => {
    const clock = new FakeSyncClock(1_000_000, () => 0.5);
    const session = makeSession(crypto.randomUUID());
    const device = ensureDevice();
    const phoneId = crypto.randomUUID();

    const requests = installCountingFetch(clock, (req) => {
      if (req.method === "POST" && req.pathname === "/v1/environments") {
        return okResponse({ environment_id: device.id });
      }
      if (req.method === "PATCH" && req.pathname === `/v1/sessions/${session.id}`) {
        return okResponse({ companion_online: true });
      }
      return okResponse(req.method === "GET" ? [] : {});
    });

    const handle = await startSync(device, session, broker, { clock });
    if (!handle) throw new Error("expected sync handle");
    try {
      await clock.flushMicrotasks();
      const baseline = requests.length;
      usageFetchCount = 0;

      // Simulate 1 active minute: 6 local messages (every 10s, each echoing self events.appended)
      // and 2 companion messages (at 20s and 50s).
      for (let step = 1; step <= 6; step += 1) {
        session.records.push(userRecord(`local-${step}`, `turn ${step}`));
        await clock.advanceBy(2_000);
        fakeSocketIo.sockets[0]?.serverEmit("events.appended", {
          session_id: session.id,
          sender_device_id: device.id,
        });
        if (step === 2 || step === 5) {
          fakeSocketIo.sockets[0]?.serverEmit("events.appended", {
            session_id: session.id,
            sender_device_id: phoneId,
          });
        }
        await clock.advanceBy(8_000);
      }

      const activeRequests = requests.slice(baseline);
      const countsByKind: Record<string, number> = {};
      for (const req of activeRequests) {
        const key = `${req.method} ${req.pathname.replace(session.id, ":id")}`;
        countsByKind[key] = (countsByKind[key] ?? 0) + 1;
      }

      expect(countsByKind).toEqual({
        "POST /v1/sessions/:id/events": 6,
        "GET /v1/sessions/:id/events": 3,
        "PATCH /v1/sessions/:id": 1,
      });
      expect(activeRequests).toHaveLength(10);
      expect(usageFetchCount).toBe(1);
    } finally {
      handle.stop();
    }
  });
});
