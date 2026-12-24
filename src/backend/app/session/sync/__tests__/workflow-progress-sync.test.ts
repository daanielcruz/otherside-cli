import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFakeSocketIo } from "@/backend/shared/__tests__/fake-socket.ts";
import { signInTestAccount } from "@/backend/shared/__tests__/local-trust.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import {
  b64uDecode,
  decryptEvent,
  type EventEnvelope,
  unwrapEnvBroadcast,
} from "@/backend/shared/e2ee.ts";
import {
  ensureSessionKey,
  type RatchetCacheEntry,
  ratchetKeyFor,
} from "@/backend/shared/session-crypto.ts";
import {
  _resetBackgroundTaskProviderForTests,
  registerBackgroundTaskProvider,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";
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
import type { WorkflowProgressPayload } from "../rails/workflow-progress.ts";

function isRegistered(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch {
    return false;
  }
}

/** Fills the kernel channels a live sync reads when nothing registered them yet. */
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
const { startSync } = await import("../start.ts");
const clearLiveSyncChannels = seedLiveSyncChannels();

afterAll(() => {
  clearLiveSyncChannels();
  fakeSocketIo.restore();
});

const KEY_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const ACCOUNT_PRIV = new Uint8Array(32).fill(7);
const DEC = new TextDecoder();
const originalFetch = globalThis.fetch;

interface PostedEvent {
  type: string;
  counter: number;
  payload: EventEnvelope;
}

/** A broker that accepts everything and keeps every posted session event. */
function installBroker(): PostedEvent[] {
  const posted: PostedEvent[] = [];
  const handler = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    if (method === "POST" && url.pathname.endsWith("/events")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { events?: PostedEvent[] };
      posted.push(...(body.events ?? []));
    }
    const data =
      method === "POST" && url.pathname === "/v1/environments"
        ? { environment_id: ensureDevice().id }
        : method === "GET"
          ? []
          : {};
    return Response.json({ status: "success", data, request_id: "request-1" });
  };
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
  return posted;
}

const broker: Broker = {
  read: () => ({ provider: "anthropic", model: "placeholder-model", permissionMode: "default" }),
  subscribe: () => () => {},
  dispatch: () => {},
};

function snapshot(
  sessionId: string,
  status: WorkflowProgressPayload["status"],
): WorkflowProgressPayload {
  return {
    session_id: sessionId,
    run_id: "wf_placeholder01",
    call_id: "call-placeholder",
    name: "placeholder-review",
    status,
    current_phase: "Verify",
    phases: [{ title: "Verify", status: "running", done: 1, running: 1, failed: 0, total: 2 }],
    totals: {
      done: 1,
      running: status === "running" ? 1 : 0,
      queued: 0,
      failed: 0,
      refused: 0,
      skipped: 0,
      stopped: 0,
      total: 2,
    },
    failures: [],
    failures_total: 0,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:01.000Z",
  };
}

/** The `agent_progress` broadcasts the CLI sent, opened with the account key. */
function openedProgressBroadcasts(): Record<string, unknown>[] {
  const device = ensureDevice();
  const account = accountKeyFromPrivate(KEY_ID, ACCOUNT_PRIV);
  return fakeSocketIo.sockets
    .flatMap((socket) => socket.emitted)
    .filter((emit) => emit.event === "broadcast")
    .map((emit) => emit.payload as { event: string; payload: unknown })
    .filter((frame) => frame.event === "agent_progress")
    .map((frame) => {
      const env = frame.payload as {
        sender_device_id: string;
        salt: string;
        entries: Array<{ device_id: string; n: string; ct: string }>;
      };
      const entry = env.entries.find((candidate) => candidate.device_id === KEY_ID);
      if (!entry) throw new Error("broadcast not wrapped to the account key");
      const plaintext = unwrapEnvBroadcast({
        recipientPriv: account.priv,
        senderPub: device.pub,
        salt: b64uDecode(env.salt),
        senderDeviceId: env.sender_device_id,
        recipientDeviceId: KEY_ID,
        wrapped: { v: 1, n: entry.n, ct: entry.ct },
      });
      return JSON.parse(DEC.decode(plaintext)) as Record<string, unknown>;
    });
}

function openSessionEvent(session: Session, event: PostedEvent): Record<string, unknown> {
  const device = ensureDevice();
  const ratchetKey = ratchetKeyFor(
    new Map<string, RatchetCacheEntry>(),
    ensureSessionKey(session.id),
    device.id,
    event.counter,
  );
  const plaintext = decryptEvent({
    ratchetKey,
    sessionId: session.id,
    eventType: event.type,
    senderDeviceId: device.id,
    envelope: event.payload,
  });
  return JSON.parse(DEC.decode(plaintext)) as Record<string, unknown>;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 80));
}

describe("workflow progress through a live session sync", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    home = mkdtempSync(join(tmpdir(), "sync-workflow-progress-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, ACCOUNT_PRIV));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("a moving run is an encrypted broadcast and its terminal state an encrypted session event", async () => {
    const session: Session = {
      id: crypto.randomUUID(),
      cwd: "/placeholder/project",
      records: [],
      usageRecords: [],
    };
    const posted = installBroker();
    let current = [snapshot(session.id, "running")];
    const listeners = new Set<() => void>();

    const handle = await startSync(ensureDevice(), session, broker, {
      workflowProgress: {
        list: () => current,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    await settle();

    current = [snapshot(session.id, "completed")];
    for (const listener of listeners) listener();
    await settle();
    handle?.stop();

    const live = openedProgressBroadcasts();
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      op: "workflow_progress",
      session_id: session.id,
      run_id: "wf_placeholder01",
      status: "running",
    });

    const settled = posted.filter((event) => event.type === "workflow_progress");
    expect(settled).toHaveLength(1);
    expect(JSON.stringify(settled[0]?.payload)).not.toContain("placeholder-review");
    const opened = settled[0] ? openSessionEvent(session, settled[0]) : null;
    expect(opened).toMatchObject({ run_id: "wf_placeholder01", status: "completed" });
    expect(listeners.size).toBe(0);
  });
});
