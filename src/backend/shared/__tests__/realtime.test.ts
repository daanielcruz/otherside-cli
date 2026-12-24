import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { loadOrCreateAccountRootCandidate } from "@/backend/shared/account-root-candidate-store.ts";
import { ensureSessionKey } from "@/backend/shared/session-crypto.ts";
import { subscribeRemoteInvalidated } from "@/kernel/channels/remote-sync.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { type FakeSocket, installFakeSocketIo } from "./fake-socket.ts";
import {
  ERASED_TRUST,
  type LocalTrust,
  localTrust,
  signInTestAccount,
  TEST_USER_ID,
} from "./local-trust.ts";

const fakeSocketIo = await installFakeSocketIo();
const { sockets } = fakeSocketIo;

const { refreshSocketAuth, subscribeChannel } = await import("../realtime.ts");
const { watchAccessRequests } = await import("@/backend/app/account-access.ts");
const { revokeCurrentAccountTrust } = await import("@/backend/app/account-trust-revocation.ts");
const { ensureDevice } = await import("@/backend/shared/device.ts");
const { setRemoteEnabled, isRemoteEnabled } = await import("@/backend/app/session/state.ts");

afterAll(() => {
  fakeSocketIo.restore();
});

function onlySocket(): FakeSocket {
  expect(sockets).toHaveLength(1);
  const socket = sockets[0];
  if (!socket) throw new Error("missing fake socket");
  return socket;
}

describe("shared realtime authentication refresh", () => {
  beforeEach(() => {
    sockets.length = 0;
  });

  test("separates durable wakeups from acknowledged reconnects and reports socket state", async () => {
    const states: boolean[] = [];
    let wakeups = 0;
    let reconnects = 0;
    const channel = await subscribeChannel({
      topic: "session:example:events",
      accessToken: "test-token",
      onConnectionState: (connected) => states.push(connected),
      onEventsAppended: () => {
        wakeups += 1;
      },
      onReconnect: () => {
        reconnects += 1;
      },
    });
    const socket = onlySocket();
    socket.serverEmit("events.appended", { session_id: "example" });
    expect(wakeups).toBe(1);
    expect(reconnects).toBe(0);
    socket.disconnect();
    socket.holdAckEvents.add("join");
    socket.connect();
    await Promise.resolve();
    expect(states).toEqual([true, false, true]);
    expect(reconnects).toBe(0);
    socket.heldAcks.get("join")?.(null, { ok: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reconnects).toBe(1);
    channel.close();
  });

  test("keeps the reconnect wakeup default for existing event consumers", async () => {
    let wakeups = 0;
    const channel = await subscribeChannel({
      topic: "session:example:events",
      accessToken: "test-token",
      onReconnect: () => {
        wakeups += 1;
      },
    });
    onlySocket().serverEmit("events.appended", {});
    expect(wakeups).toBe(1);
    channel.close();
  });

  test("volatile sends never use acknowledgements or queue while disconnected", async () => {
    const channel = await subscribeChannel({
      topic: "session:example:events",
      accessToken: "test-token",
    });
    const socket = onlySocket();
    const frame = { event: "design.presence", payload: { session_id: "example" } };
    channel.sendVolatile(frame);
    expect(socket.volatileEmitted).toEqual([
      {
        event: "broadcast",
        payload: { room: "session:example:events", ...frame },
      },
    ]);
    socket.disconnect();
    channel.sendVolatile(frame);
    expect(channel.connected).toBe(false);
    expect(socket.volatileEmitted).toHaveLength(1);
    expect(socket.emitted.filter(({ event }) => event === "broadcast")).toHaveLength(0);
    channel.close();
  });

  test("reconnects the same socket and rejoins every room", async () => {
    expect(await refreshSocketAuth("unused")).toBe(false);

    let firstReconnects = 0;
    let secondReconnects = 0;
    const first = await subscribeChannel({
      topic: "session:first:events",
      accessToken: "token-a",
      onReconnect: () => {
        firstReconnects += 1;
      },
    });
    const second = await subscribeChannel({
      topic: "session:second:events",
      accessToken: "token-a",
      onReconnect: () => {
        secondReconnects += 1;
      },
    });

    const socket = onlySocket();
    socket.connected = false;

    expect(await refreshSocketAuth("token-b")).toBe(true);
    await Promise.resolve();

    expect(sockets).toHaveLength(1);
    expect(socket.connectCalls).toBe(1);
    expect(socket.auth).toEqual({ token: "token-b" });
    expect(firstReconnects).toBe(1);
    expect(secondReconnects).toBe(1);
    const joinedRooms = socket.emitted
      .filter(({ event }) => event === "join")
      .map(({ payload }) => payload);
    expect(joinedRooms).toEqual([
      "session:first:events",
      "session:second:events",
      "session:first:events",
      "session:second:events",
    ]);

    first.close();
    second.close();
  });
});

describe("a revoked device on the shared socket", () => {
  const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const ENV_TOPIC = `user:${TEST_USER_ID}:env`;
  const HELD_TRUST: LocalTrust = {
    accountKey: true,
    pendingRoot: true,
    auth: true,
    sessionKeys: 1,
  };

  let home: string;
  let accessToken: string;
  let sessionId: string;
  let sessionKey: Uint8Array;
  let noticeTrust: LocalTrust[];
  let stopNotices: () => void;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    sockets.length = 0;
    home = mkdtempSync(join(tmpdir(), "realtime-revocation-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    accessToken = signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
    loadOrCreateAccountRootCandidate("replace_root", KEY_ID);
    sessionId = crypto.randomUUID();
    sessionKey = ensureSessionKey(sessionId);
    noticeTrust = [];
    stopNotices = subscribeRemoteInvalidated(() => noticeTrust.push(localTrust()));
  });

  afterEach(() => {
    stopNotices();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  function expectErasedBeforeOneNotice(): void {
    expect(localTrust()).toEqual(ERASED_TRUST);
    expect(noticeTrust).toEqual([ERASED_TRUST]);
    expect(ensureSessionKey(sessionId)).not.toEqual(sessionKey);
  }

  test("the account subscription erases a targeted revoke with Remote off, once with restart cleanup", async () => {
    setRemoteEnabled(false);
    const device = ensureDevice();
    const stop = await watchAccessRequests(() => {});
    try {
      onlySocket().serverEmit("revoke", { cli_device_id: device.id, reason: "unpaired" });
      await settle();
      expectErasedBeforeOneNotice();
      revokeCurrentAccountTrust("unpaired");
      expect(noticeTrust).toEqual([ERASED_TRUST]);
      expect(isRemoteEnabled()).toBe(false);
    } finally {
      stop();
    }
  });

  test("the account subscription ignores another environment's revoke", async () => {
    ensureDevice();
    const stop = await watchAccessRequests(() => {});
    try {
      onlySocket().serverEmit("revoke", { cli_device_id: crypto.randomUUID() });
      await settle();
      expect(localTrust()).toEqual(HELD_TRUST);
      expect(noticeTrust).toEqual([]);
    } finally {
      stop();
    }
  });

  test("a server disconnect reconnects to revalidate the credential instead of silently losing revokes", async () => {
    const channel = await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    const socket = onlySocket();
    try {
      socket.connected = false;
      socket.serverEmit("disconnect", "io server disconnect");
      expect(socket.connectCalls).toBe(1);
      socket.serverEmit("connect_error", new Error("device_revoked"));
      await settle();
      expectErasedBeforeOneNotice();
    } finally {
      channel.close();
    }
  });

  test("a device_revoked socket error erases local trust without Remote sync", async () => {
    const channel = await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    try {
      onlySocket().serverEmit("error", { code: "device_revoked" });
      await settle();
      expectErasedBeforeOneNotice();
    } finally {
      channel.close();
    }
  });

  test("a device_revoked connect error erases local trust once and never reconnects", async () => {
    await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    const socket = onlySocket();

    socket.serverEmit("connect_error", new Error("device_revoked"));
    socket.serverEmit("connect_error", new Error("device_revoked"));
    await settle();

    expectErasedBeforeOneNotice();
    expect(socket.connected).toBe(false);
    expect(await refreshSocketAuth(accessToken)).toBe(false);
    expect(socket.connectCalls).toBe(0);
    expect(sockets).toHaveLength(1);
  });

  test("a device_revoked auth.refresh acknowledgement is terminal", async () => {
    await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    const socket = onlySocket();
    socket.acks.set("auth.refresh", { ok: false, error: "device_revoked" });

    expect(await refreshSocketAuth(accessToken)).toBe(false);
    await settle();

    expectErasedBeforeOneNotice();
    expect(socket.connected).toBe(false);
    expect(await refreshSocketAuth(accessToken)).toBe(false);
    expect(socket.connectCalls).toBe(0);
  });

  test("a device_revoked join acknowledgement fails the join and is terminal", async () => {
    await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    const socket = onlySocket();
    socket.acks.set("join", { ok: false, error: "device_revoked" });

    const joining = subscribeChannel({ topic: "session:placeholder:events", accessToken });
    await expect(joining).rejects.toThrow("device_revoked");
    await settle();

    expectErasedBeforeOneNotice();
    expect(socket.connected).toBe(false);
    expect(await refreshSocketAuth(accessToken)).toBe(false);
    expect(socket.connectCalls).toBe(0);
  });

  test("a device_revoked rejoin acknowledgement is terminal and skips the reconnect hook", async () => {
    let reconnects = 0;
    await subscribeChannel({
      topic: ENV_TOPIC,
      accessToken,
      onReconnect: () => {
        reconnects += 1;
      },
    });
    const socket = onlySocket();
    socket.acks.set("join", { ok: false, error: "device_revoked" });

    socket.serverEmit("connect");
    socket.serverEmit("connect");
    await settle();

    expectErasedBeforeOneNotice();
    expect(reconnects).toBe(0);
    expect(socket.connected).toBe(false);
    expect(await refreshSocketAuth(accessToken)).toBe(false);
  });

  test("a device_revoked broadcast acknowledgement is terminal", async () => {
    const channel = await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    const socket = onlySocket();
    socket.acks.set("broadcast", { ok: false, error: "device_revoked" });

    channel.send({ event: "presence", payload: {} });
    channel.send({ event: "presence", payload: {} });
    await settle();

    expectErasedBeforeOneNotice();
    expect(socket.connected).toBe(false);
    expect(await refreshSocketAuth(accessToken)).toBe(false);
    expect(socket.connectCalls).toBe(0);
  });

  test("an unauthorized join or broadcast acknowledgement stays recoverable", async () => {
    let reconnects = 0;
    const channel = await subscribeChannel({
      topic: ENV_TOPIC,
      accessToken,
      onReconnect: () => {
        reconnects += 1;
      },
    });
    const socket = onlySocket();
    socket.acks.set("join", { ok: false, error: "unauthorized" });
    socket.acks.set("broadcast", { ok: false, error: "unauthorized" });

    socket.serverEmit("connect");
    channel.send({ event: "presence", payload: {} });
    await settle();

    expect(localTrust()).toEqual(HELD_TRUST);
    expect(noticeTrust).toEqual([]);
    expect(reconnects).toBe(0);
    expect(socket.disconnectCalls).toBe(0);

    socket.connected = false;
    expect(await refreshSocketAuth(accessToken)).toBe(true);
    expect(socket.connectCalls).toBe(1);
    channel.close();
  });

  test("an unauthorized connect error or refresh stays recoverable", async () => {
    const channel = await subscribeChannel({ topic: ENV_TOPIC, accessToken });
    const socket = onlySocket();

    socket.serverEmit("connect_error", new Error("unauthorized"));
    socket.acks.set("auth.refresh", { ok: false, error: "unauthorized" });
    expect(await refreshSocketAuth(accessToken)).toBe(false);
    await settle();

    expect(localTrust()).toEqual(HELD_TRUST);
    expect(noticeTrust).toEqual([]);
    expect(socket.disconnectCalls).toBe(0);

    socket.connected = false;
    expect(await refreshSocketAuth(accessToken)).toBe(true);
    expect(socket.connectCalls).toBe(1);
    channel.close();
  });

  test("a revoked credential this CLI no longer holds leaves its trust alone", async () => {
    await subscribeChannel({ topic: ENV_TOPIC, accessToken: "replaced-access-token" });
    const socket = onlySocket();

    socket.serverEmit("connect_error", new Error("device_revoked"));
    await settle();

    expect(localTrust()).toEqual(HELD_TRUST);
    expect(noticeTrust).toEqual([]);
    expect(socket.connected).toBe(false);
  });
});
