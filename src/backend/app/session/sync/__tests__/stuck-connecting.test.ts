import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFakeSocketIo } from "@/backend/shared/__tests__/fake-socket.ts";
import { signInTestAccount } from "@/backend/shared/__tests__/local-trust.ts";
import { accountKeyFromPrivate } from "@/backend/shared/account-key.ts";
import { saveAccountKey } from "@/backend/shared/account-key-store.ts";
import { currentUserId } from "@/backend/shared/auth.ts";
import { ensureDevice } from "@/backend/shared/device.ts";
import {
  bindSessionOwner,
  loadSyncedAnchor,
  persistSyncedAnchor,
} from "@/backend/shared/session-crypto.ts";
import {
  _resetBackgroundTaskProviderForTests,
  registerBackgroundTaskProvider,
  subscribeBackgroundTaskCompletion,
} from "@/kernel/channels/background-tasks.ts";
import { getRemoteSyncStatus } from "@/kernel/channels/remote-sync.ts";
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
const { resumeRemoteSync } = await import("../bootstrap.ts");
const { getActiveSyncSessionId } = await import("../session-status.ts");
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

function makeSession(id: string): Session {
  return {
    id,
    cwd: "/placeholder/project",
    records: [{ type: "session_meta", remoteEnabled: true } as Session["records"][number]],
    usageRecords: [],
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("session switch with an in-flight 404 events read", () => {
  let home: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(() => {
    fakeSocketIo.sockets.length = 0;
    resumeRemoteSync();
    home = mkdtempSync(join(tmpdir(), "sync-stuck-connecting-"));
    isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
    signInTestAccount();
    saveAccountKey(accountKeyFromPrivate(KEY_ID, new Uint8Array(32).fill(7)));
  });

  afterEach(() => {
    resumeRemoteSync();
    globalThis.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(home);
  });

  test("starts a new run and becomes active after a stopped run receives a late 404", async () => {
    const sessionA = crypto.randomUUID();
    const sessionB = crypto.randomUUID();
    const session = makeSession(sessionA);
    const userId = currentUserId();
    if (!userId) throw new Error("expected signed-in test account");
    expect(bindSessionOwner(sessionB, userId)).toBe(true);
    persistSyncedAnchor(sessionB, "anchor-b");

    const registeredSessions: string[] = [];
    let holdNextEventsGet = false;
    let releaseHeldEventsGet: ((response: Response) => void) | null = null;

    const handler = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = init?.method ?? "GET";

      if (method === "POST" && url.pathname === "/v1/environments") {
        return Response.json({
          status: "success",
          data: { environment_id: ensureDevice().id },
          request_id: "req-env",
        });
      }
      if (method === "POST" && url.pathname === "/v1/sessions") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: string };
        if (body.id) registeredSessions.push(body.id);
        return Response.json({ status: "success", data: {}, request_id: "req-session" });
      }
      if (method === "GET" && url.pathname.endsWith("/events") && holdNextEventsGet) {
        holdNextEventsGet = false;
        return new Promise<Response>((resolve) => {
          releaseHeldEventsGet = resolve;
        });
      }
      return Response.json({
        status: "success",
        data: method === "GET" ? [] : {},
        request_id: "req-ok",
      });
    };
    globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });

    const deactivate = activateStringViewRemoteSync({
      session,
      broker,
    } as unknown as Parameters<typeof activateStringViewRemoteSync>[0]);

    try {
      await waitFor(() => getRemoteSyncStatus() === "active");
      expect(getRemoteSyncStatus()).toBe("active");
      expect(registeredSessions).toContain(sessionA);

      // Hold the next incoming events read from run A.
      holdNextEventsGet = true;
      for (const socket of fakeSocketIo.sockets) {
        socket.serverEmit("events.appended", {
          session_id: sessionA,
          sender_device_id: "companion-device-1",
        });
      }
      await waitFor(() => releaseHeldEventsGet !== null);
      expect(releaseHeldEventsGet).not.toBeNull();

      // Switch session.id in place, stop run A, then release the held 404.
      session.id = sessionB;
      notifyRemoteInvalidated();
      await waitFor(() => getActiveSyncSessionId() !== sessionA);

      if (!releaseHeldEventsGet) throw new Error("expected held events request");
      const release = releaseHeldEventsGet as (response: Response) => void;
      release(
        Response.json(
          {
            status: "error",
            error_code: "not_found",
            message: "session not found",
            request_id: "req-404",
          },
          { status: 404 },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));

      // Trigger another check in case the supervisor did not start in the same tick.
      notifyRemoteInvalidated();

      await waitFor(
        () => getRemoteSyncStatus() === "active" && getActiveSyncSessionId() === sessionB,
      );

      expect(getRemoteSyncStatus()).toBe("active");
      expect(getActiveSyncSessionId()).toBe(sessionB);
      expect(registeredSessions).toContain(sessionB);
      expect(loadSyncedAnchor(sessionB)).toBe("anchor-b");
    } finally {
      deactivate();
    }
  });
});
