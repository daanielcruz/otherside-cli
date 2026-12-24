import { decodeUserId, loadFreshAuth } from "@/backend/shared/auth.ts";
import { type Device, ensureDevice } from "@/backend/shared/device.ts";
import {
  bindSessionOwner,
  encryptSessionMetadata,
  ensureSessionKey,
} from "@/backend/shared/session-crypto.ts";
import { type SessionStatus, subscribeSessionStatus } from "@/kernel/channels/session-events.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";
import { getSessionTitle } from "@/store/session-title/index.ts";
import { patchSessionRow, sessionModelFields, upsertSessionRow } from "./session-api.ts";

export type SessionSyncStatus = SessionStatus;

let sessionSyncStatus: SessionSyncStatus = "idle";
let activeSyncSessionId: string | null = null;
// Whether the backend row for the active session exists (bootstrap done).
// Status/title PATCHes before registration match zero rows, so suppressing them
// lets the register payload carry the freshest local status instead.
let sessionRegistered = false;

export function getActiveSyncSessionId(): string | null {
  return activeSyncSessionId;
}

export function setActiveSyncSessionId(id: string | null): void {
  activeSyncSessionId = id;
  if (id === null) sessionRegistered = false;
}

export function setSessionRegistered(registered: boolean): void {
  sessionRegistered = registered;
}

export function getSessionSyncStatus(): SessionSyncStatus {
  return sessionSyncStatus;
}

function encryptedMetadata(
  sessionId: string,
  device: Device,
  field: "title" | "project" | "branch",
  plaintext: string,
) {
  return encryptSessionMetadata({
    sessionId,
    senderDeviceId: device.id,
    sessionKey: ensureSessionKey(sessionId),
    ratchet: new Map(),
    field,
    plaintext,
  });
}

export async function setSessionStatus(status: SessionSyncStatus): Promise<void> {
  sessionSyncStatus = status;
  const sessionId = activeSyncSessionId;
  if (!sessionId || !sessionRegistered) return;
  const auth = await loadFreshAuth();
  if (!auth || !bindSessionOwner(sessionId, decodeUserId(auth.accessToken))) return;
  try {
    // Cortex owns updated_at/ended_at (derived from status) — a client-set
    // timestamp is rejected by the strict PATCH schema.
    await patchSessionRow(sessionId, auth.accessToken, { status });
  } catch {}
}

// The companion shows this as the session headline; the cwd + branch drop to a
// subline. Generated or resumed titles reach the backend through here.
export async function setSessionTitle(title: string, expectedSessionId?: string): Promise<boolean> {
  const sessionId = expectedSessionId ?? activeSyncSessionId;
  if (!sessionId || activeSyncSessionId !== sessionId || !sessionRegistered) return false;
  const auth = await loadFreshAuth();
  if (!auth || activeSyncSessionId !== sessionId || !sessionRegistered) return false;
  if (!bindSessionOwner(sessionId, decodeUserId(auth.accessToken))) return false;
  try {
    const response = await patchSessionRow(sessionId, auth.accessToken, {
      title: encryptedMetadata(sessionId, ensureDevice(), "title", title),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function disconnectSessionRow(sessionId: string): Promise<void> {
  const auth = await loadFreshAuth();
  if (!auth || !bindSessionOwner(sessionId, decodeUserId(auth.accessToken))) return;
  try {
    await patchSessionRow(sessionId, auth.accessToken, { status: "disconnected" });
  } catch {}
}

subscribeSessionStatus((status) => {
  void setSessionStatus(status).catch(() => {});
});

export async function registerRemoteSession(
  device: Device,
  session: Session,
  broker: Broker,
  accessToken: string,
  sessionId = session.id,
  signal?: AbortSignal,
): Promise<void> {
  if (!bindSessionOwner(sessionId, decodeUserId(accessToken))) {
    throw new Error("session belongs to another account");
  }
  const project = session.cwd;
  const branch = session.gitBranch || null;
  const title = getSessionTitle();
  const body = {
    id: sessionId,
    environment_id: device.id,
    ...sessionModelFields(broker),
    status: sessionSyncStatus,
    project: encryptedMetadata(sessionId, device, "project", project),
    branch: branch ? encryptedMetadata(sessionId, device, "branch", branch) : null,
    // Omit the title when absent so the upsert never clobbers a title the
    // backend already holds. Cortex owns identity and lifecycle columns:
    // user_id (from the JWT actor) and created_at/updated_at/deleted_at are
    // set server-side and rejected by the strict schema if sent here.
    ...(title ? { title: encryptedMetadata(sessionId, device, "title", title) } : {}),
  };

  await upsertSessionRow(accessToken, body, signal);
}
