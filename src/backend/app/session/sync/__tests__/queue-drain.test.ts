import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Device } from "@/backend/shared/device.ts";
import { decryptEvent, type EventEnvelope } from "@/backend/shared/e2ee.ts";
import {
  claimOutgoingCounters,
  ensureSessionKey,
  type RatchetCacheEntry,
  ratchetKeyFor,
  sendEncryptedEvent,
} from "@/backend/shared/session-crypto.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { Session } from "@/kernel/std/types/session.ts";
import { EMPTY_SYNC_CURSOR } from "../cursor.ts";
import { clearActiveEmitters, setActivePushEmitter } from "../events.ts";
import { emitQueuedInputDrained } from "../queue-drain.ts";
import { syncOutgoingEvents } from "../rails/durable.ts";

const DEC = new TextDecoder();
const DEVICE_ID = "11111111-1111-4111-8111-111111111111";

let base: string;
let isolatedEnv: IsolatedTestEnv | undefined;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "otherside-remote-drain-test-"));
  isolatedEnv = isolateTestEnv({ root: base, configDir: base, remoteHomeDir: base });
  fetchSpy = spyOn(globalThis, "fetch");
});

afterEach(() => {
  clearActiveEmitters();
  fetchSpy.mockRestore();
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(base);
});

// Bun's fetch type carries a `preconnect` static; Object.assign builds a
// structurally complete stand-in so no cast is needed anywhere.
function installFetch(
  handler: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
): void {
  fetchSpy.mockImplementation(Object.assign(handler, { preconnect: () => {} }));
}

interface SentRow {
  url: string;
  type?: string;
  counter?: number;
  payload?: EventEnvelope;
  sender_device_id?: string;
}

function stubFetch(): SentRow[] {
  const sent: SentRow[] = [];
  installFetch(async (url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      sender_device_id?: string;
      events?: Array<{
        type?: string;
        payload?: EventEnvelope;
        counter?: number;
      }>;
    };
    for (const ev of body.events ?? []) {
      const row: SentRow = { url: String(url) };
      if (ev.type !== undefined) row.type = ev.type;
      if (ev.payload !== undefined) row.payload = ev.payload;
      if (ev.counter !== undefined) row.counter = ev.counter;
      if (body.sender_device_id !== undefined) row.sender_device_id = body.sender_device_id;
      sent.push(row);
    }
    return new Response(
      JSON.stringify({
        status: "success",
        data: { inserted: body.events?.length ?? 0 },
        request_id: "t",
      }),
      { status: 200 },
    );
  });
  return sent;
}

// Mirrors the push-emitter wiring in start.ts: a direct encrypted send that
// mints its counter at call time. The returned array collects the in-flight
// sends so the test can await them (emitPushEvent is fire-and-forget).
function installPushEmitter(session: Session): Promise<void>[] {
  const device = { id: DEVICE_ID } as Device;
  const sessionKey = ensureSessionKey(session.id);
  const ratchet = new Map<string, RatchetCacheEntry>();
  const inFlight: Promise<void>[] = [];
  setActivePushEmitter((eventType, plaintext) => {
    const send = sendEncryptedEvent({
      device,
      session,
      userId: "user-1",
      accessToken: "token",
      sessionKey,
      ratchet,
      eventType,
      plaintext,
    }).then(() => {});
    inFlight.push(send);
    return send;
  });
  return inFlight;
}

function makeSession(): Session {
  return { id: crypto.randomUUID(), records: [] } as unknown as Session;
}

function drained(text: string, remotePayload?: unknown): DrainedQueuedMessage {
  return { text, blocks: [], ...(remotePayload !== undefined ? { remotePayload } : {}) };
}

function decryptRow(session: Session, row: SentRow): Record<string, unknown> {
  const sessionKey = ensureSessionKey(session.id);
  const ratchetKey = ratchetKeyFor(
    new Map<string, RatchetCacheEntry>(),
    sessionKey,
    DEVICE_ID,
    row.counter ?? 0,
  );
  const plaintext = decryptEvent({
    ratchetKey,
    sessionId: session.id,
    eventType: row.type ?? "",
    senderDeviceId: DEVICE_ID,
    envelope: row.payload as EventEnvelope,
  });
  return JSON.parse(DEC.decode(plaintext)) as Record<string, unknown>;
}

async function syncHistory(session: Session): Promise<SentRow[]> {
  const sent = stubFetch();
  const result = await syncOutgoingEvents({
    device: { id: DEVICE_ID } as Device,
    session,
    userId: "user-1",
    accessToken: "token",
    sessionKey: ensureSessionKey(session.id),
    ratchet: new Map<string, RatchetCacheEntry>(),
    fromIndex: 0,
    cursor: EMPTY_SYNC_CURSOR,
  });
  expect(result.idx).toBe(session.records.length);
  expect(result.authStatus).toBeNull();
  return sent;
}

describe("durable queued input lifecycle", () => {
  it("retains local queue identity for history replay without a live drain", async () => {
    const session = makeSession();
    session.records = [
      { type: "injection_queued", source: "user", text: "typed input", queueId: "q-local" },
      { type: "user_message", content: "typed input", queueId: "q-local" },
    ];
    const sent = await syncHistory(session);
    expect(sent.map((row) => row.type)).toEqual(["queued_input", "user_message"]);
    expect(sent.map((row) => decryptRow(session, row))).toEqual([
      { text: "typed input", source: "user", queueId: "q-local" },
      { text: "typed input", queueId: "q-local" },
    ]);
  });

  it("syncs an app-originated delivery without echoing its queue entry or message", async () => {
    const session = makeSession();
    session.records = [
      {
        type: "injection_queued",
        source: "user",
        text: "app input",
        queueId: "q-app",
        remotePayload: { text: "app input", queueId: "q-app" },
      },
      { type: "user_message", content: "app input", queueId: "q-app", isRemote: true },
      { type: "user_message", content: "idle app input", isRemote: true },
      { type: "injection_queued", source: "system", text: "system notice" },
    ];
    const sent = await syncHistory(session);
    expect(sent.map((row) => row.type)).toEqual(["queued_input_drained"]);
    expect(decryptRow(session, sent[0]!)).toEqual({ text: "app input", queueId: "q-app" });
  });

  it("syncs queue cancellation so it survives app reload", async () => {
    const session = makeSession();
    session.records = [
      {
        type: "injection_queued",
        source: "user",
        text: "cancelled input",
        queueId: "q-cancel",
      },
      { type: "injection_dequeued", text: "cancelled input", queueId: "q-cancel" },
    ];
    const sent = await syncHistory(session);
    expect(sent.map((row) => row.type)).toEqual(["queued_input", "queued_input_cancelled"]);
    expect(decryptRow(session, sent[1]!)).toEqual({ text: "cancelled input", queueId: "q-cancel" });
  });

  it("suppresses historical queued inputs before the latest assistant reply while keeping live ones", async () => {
    const session = makeSession();
    session.records = [
      { type: "injection_queued", source: "user", text: "old mid-turn msg" },
      { type: "injection_dequeued", text: "old cancelled" },
      { type: "user_message", content: "turn 1" },
      { type: "assistant_message", content: "reply 1" },
      { type: "injection_queued", source: "user", text: "live queued msg", queueId: "q-live" },
    ];
    const sent = await syncHistory(session);
    expect(sent.map((row) => row.type)).toEqual([
      "user_message",
      "assistant_message",
      "queued_input",
    ]);
    expect(decryptRow(session, sent[2]!)).toEqual({
      text: "live queued msg",
      source: "user",
      queueId: "q-live",
    });
  });
});

describe("emitQueuedInputDrained", () => {
  it("sends one decryptable session event per drained message", async () => {
    const session = makeSession();
    const sent = stubFetch();
    const inFlight = installPushEmitter(session);

    emitQueuedInputDrained([
      drained("first message", { queue_id: "q-123" }),
      drained("second message"),
    ]);
    await Promise.all(inFlight);

    expect(sent).toHaveLength(2);
    for (const row of sent) {
      expect(row.url.includes("/v1/sessions/") && row.url.includes("/events")).toBe(true);
      expect(row.type).toBe("queued_input_drained");
      expect(row.sender_device_id).toBe(DEVICE_ID);
    }
    // Counters mint synchronously in call order, so they stay monotonic.
    expect(sent[0]?.counter).toBe(1);
    expect(sent[1]?.counter).toBe(2);
    expect(decryptRow(session, sent[0]!)).toEqual({
      text: "first message",
      queue_id: "q-123",
    });
    expect(decryptRow(session, sent[1]!)).toEqual({ text: "second message" });
  });

  it("carries the queue id under any of the app's identity keys", async () => {
    const session = makeSession();
    const sent = stubFetch();
    const inFlight = installPushEmitter(session);

    emitQueuedInputDrained([
      drained("by camel", { queueId: "q-camel" }),
      drained("by id", { id: "q-plain" }),
      drained("non-string id ignored", { id: 42 }),
    ]);
    await Promise.all(inFlight);

    expect(sent).toHaveLength(3);
    expect(decryptRow(session, sent[0]!)).toEqual({ text: "by camel", queue_id: "q-camel" });
    expect(decryptRow(session, sent[1]!)).toEqual({ text: "by id", queue_id: "q-plain" });
    expect(decryptRow(session, sent[2]!)).toEqual({ text: "non-string id ignored" });
  });

  it("carries local queue identity when a typed message drains mid-turn", async () => {
    const session = makeSession();
    const sent = stubFetch();
    const inFlight = installPushEmitter(session);
    emitQueuedInputDrained([
      { ...drained("typed input"), queueId: "local-queue" },
      { ...drained("missing remote id", {}), queueId: "local-fallback" },
      { ...drained("invalid remote id", { id: 42 }), queueId: "valid-fallback" },
      { ...drained("remote identity", { queue_id: "remote-queue" }), queueId: "local-id" },
    ]);
    await Promise.all(inFlight);
    expect(sent.map((row) => decryptRow(session, row))).toEqual([
      { text: "typed input", queue_id: "local-queue" },
      { text: "missing remote id", queue_id: "local-fallback" },
      { text: "invalid remote id", queue_id: "valid-fallback" },
      { text: "remote identity", queue_id: "remote-queue" },
    ]);
  });

  it("mints counters after a pending claimed range, never inside it", async () => {
    const session = makeSession();
    const sent = stubFetch();
    const inFlight = installPushEmitter(session);

    // The outbox pre-claims counters for a batch it has not delivered yet.
    const claimed = claimOutgoingCounters(session.id, ["r0", "r1", "r2"]);
    expect(claimed).toEqual([1, 2, 3]);

    emitQueuedInputDrained([drained("interleaved drain")]);
    await Promise.all(inFlight);

    expect(sent).toHaveLength(1);
    expect(sent[0]?.counter).toBe(4);
  });

  it("does nothing when no sync session is active", async () => {
    const sent = stubFetch();
    emitQueuedInputDrained([drained("orphan")]);
    await Bun.sleep(0);
    expect(sent).toHaveLength(0);
  });
});
