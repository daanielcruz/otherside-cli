import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Device } from "@/backend/shared/device.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import { type IncomingSyncState, syncIncomingEvents } from "../rails/durable.ts";

const originalFetch = globalThis.fetch;

function setFetchMock(
  handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
): void {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
}

function incomingState(): IncomingSyncState {
  return {
    cursorTs: null,
    processed: new Set(),
    ratchet: new Map(),
    watermark: new Map(),
  };
}

let home: string;
let isolatedEnv: IsolatedTestEnv | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "incoming-sync-"));
  isolatedEnv = isolateTestEnv({ root: home, configDir: home, remoteHomeDir: home });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(home);
});

function brokerError(errorCode: string, status: number): void {
  setFetchMock(async () =>
    Response.json(
      { status: "error", error_code: errorCode, message: errorCode, request_id: "request-1" },
      { status },
    ),
  );
}

function syncOnce() {
  return syncIncomingEvents({
    device: { id: "device-1" } as unknown as Device,
    session: { id: "session-1" } as Session,
    accessToken: "access-token",
    sessionKey: new Uint8Array(32),
    broker: { dispatch: () => {} } as unknown as Broker,
    state: incomingState(),
  });
}

describe("incoming session synchronization", () => {
  test("reports an automatically absent session as recoverable", async () => {
    brokerError("not_found", 404);

    expect(await syncOnce()).toBe(404);
  });

  test("reports a manual deletion as terminal", async () => {
    brokerError("session_deleted", 410);

    expect(await syncOnce()).toBe("session_deleted");
  });

  test("reports a revoked device apart from a deleted session", async () => {
    brokerError("device_revoked", 410);

    expect(await syncOnce()).toBe("device_revoked");
  });

  test("does not read a 410 with another code as a deleted session", async () => {
    brokerError("internal", 410);

    expect(await syncOnce()).toBeNull();
  });
});
