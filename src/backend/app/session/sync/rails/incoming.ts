import { buildIncomingMessage } from "@/backend/app/session/inbound.ts";
import { applyAskResponse } from "@/backend/app/session/sync/ask-response.ts";
import { CortexApiError, cortexFetch } from "@/backend/shared/cortex.ts";
import type { Device } from "@/backend/shared/device.ts";
import { decryptEvent } from "@/backend/shared/e2ee.ts";
import {
  authFailureStatus,
  type RatchetCacheEntry,
  type RemoteSessionEnd,
  ratchetKeyFor,
  remoteSessionEnd,
} from "@/backend/shared/session-crypto.ts";
import {
  answer as answerPermission,
  find as findPendingPermission,
  type PendingPermission,
  PermissionResults,
} from "@/kernel/channels/permission.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { type PermissionMode, parsePermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { Broker, Session } from "@/kernel/std/types/session.ts";

const DEC = new TextDecoder();

const PROCESSED_EVENT_CAP = 5000;
const REORDER_WINDOW = 16;
export const EVENTS_PAGE_LIMIT = 100;
export const CURSOR_OVERLAP_MS = 5_000;
export const NIL_UUID = "00000000-0000-0000-0000-000000000000";

let excludeSenderSupported = true;

export function _resetExcludeSenderSupportForTests(): void {
  excludeSenderSupported = true;
}

export function isExcludeSenderSupported(): boolean {
  return excludeSenderSupported;
}

interface IncomingEventRow {
  id: string;
  session_id: string;
  sender_device_id: string | null;
  type: string;
  payload: Record<string, unknown>;
  counter: number | null;
  ts: string;
}

export type IncomingReadResult =
  | { kind: "ok"; rowsRead: number }
  | { kind: "not_found" }
  | { kind: "ended"; end: RemoteSessionEnd }
  | { kind: "auth"; status: 401 | 403 }
  | { kind: "retryable"; retryAfterMs?: number };

export interface IncomingSyncState {
  cursorTs: string | null;
  processed: Set<string>;
  ratchet: Map<string, RatchetCacheEntry>;
  watermark: Map<string, number>;
}

export type QueuedMessageHandler = (
  text: string,
  blocks?: ContentBlock[],
  payload?: unknown,
) => void;
/** A message sent for the conversation; the decrypted event rides along as the payload. */
export type IncomingMessageHandler = QueuedMessageHandler;
export type CancelQueuedMessageHandler = (message: { text: string; queueId?: string }) => void;

export interface IncomingRowDeps {
  device: Device;
  session: Session;
  sessionId?: string;
  sessionKey: Uint8Array;
  broker: Broker;
  state: IncomingSyncState;
  onIncomingMessage?: IncomingMessageHandler | undefined;
  onQueuedMessage?: QueuedMessageHandler | undefined;
  onCancelQueuedMessage?: CancelQueuedMessageHandler | undefined;
}

function toCliPermissionMode(mode: string): PermissionMode | undefined {
  if (mode === "accept") return "accept-edits";
  if (mode === "auto") return "default";
  return parsePermissionMode(mode);
}

function remotePermissionResult(
  pending: PendingPermission,
  response: string,
  feedback: string | undefined,
): ReturnType<typeof PermissionResults.allow> | null {
  if (response === "allow") return PermissionResults.allow();
  if (response === "deny") return PermissionResults.deny(feedback);
  if (response === "allow_always") {
    // Persist only the CLI-computed rule — a companion-supplied rule string
    // would let a paired device mint arbitrary persistent grants (e.g. Bash(*)).
    if (pending.rule) return PermissionResults.allowAlways(pending.rule);
    if (pending.rules) return PermissionResults.allowAlwaysAll(pending.rules);
    return PermissionResults.allow();
  }
  return null;
}

export function isSyncableEvent(ev: Record<string, unknown>): boolean {
  const eventType = ev.type;
  if (
    eventType !== "user_message" &&
    eventType !== "change_model" &&
    eventType !== "change_permission_mode" &&
    eventType !== "permission_response" &&
    eventType !== "ask_response" &&
    eventType !== "queued_input" &&
    eventType !== "cancel_queued_input" &&
    eventType !== "queued_input_cancelled"
  ) {
    return false;
  }
  return !!ev.payload && typeof ev.payload === "object" && "ct" in ev.payload;
}

export function applyIncomingEvent(deps: {
  eventType: string;
  parsed: unknown;
  session: Session;
  sessionId?: string;
  broker: Broker;
  onIncomingMessage?: IncomingMessageHandler | undefined;
  onQueuedMessage?: QueuedMessageHandler | undefined;
  onCancelQueuedMessage?: CancelQueuedMessageHandler | undefined;
}): void {
  const {
    eventType,
    parsed,
    session,
    broker,
    onIncomingMessage,
    onQueuedMessage,
    onCancelQueuedMessage,
  } = deps;
  const sessionId = deps.sessionId ?? session.id;
  if (eventType === "queued_input") {
    const incoming = buildIncomingMessage(sessionId, parsed);
    if (!incoming) return;
    onQueuedMessage?.(incoming.text, incoming.blocks, parsed);
    return;
  }
  if (eventType === "user_message") {
    const incoming = buildIncomingMessage(sessionId, parsed);
    if (!incoming) return;
    const exists = session.records.some(
      (r) => r.type === "user_message" && r.content === incoming.text,
    );
    if (!exists) onIncomingMessage?.(incoming.text, incoming.blocks, parsed);
    return;
  }
  if (eventType === "cancel_queued_input" || eventType === "queued_input_cancelled") {
    const cancelPayload = parsed as {
      text?: string;
      queueId?: string;
      queue_id?: string;
      id?: string;
    };
    const queueId = cancelPayload.queueId ?? cancelPayload.queue_id ?? cancelPayload.id;
    if (cancelPayload.text) {
      onCancelQueuedMessage?.({
        text: cancelPayload.text,
        ...(typeof queueId === "string" ? { queueId } : {}),
      });
    }
    return;
  }
  if (eventType === "change_model") {
    const modelChange = parsed as { provider?: string; model?: string };
    if (modelChange.provider && modelChange.model) {
      broker.dispatch({
        kind: "set_route",
        route: { provider: modelChange.provider as ProviderId, model: modelChange.model },
      });
    }
    return;
  }
  if (eventType === "permission_response") {
    const permissionResponse = parsed as {
      id?: string;
      response?: string;
      feedback?: string;
    };
    if (permissionResponse.id && permissionResponse.response) {
      const pending = findPendingPermission(permissionResponse.id);
      if (!pending) return;
      const result = remotePermissionResult(
        pending,
        permissionResponse.response,
        permissionResponse.feedback,
      );
      if (result) answerPermission(permissionResponse.id, result);
    }
    return;
  }
  if (eventType === "ask_response") {
    applyAskResponse(parsed);
    return;
  }
  const modeChange = parsed as { mode?: string };
  const mode = modeChange.mode ? toCliPermissionMode(modeChange.mode) : undefined;
  if (mode !== undefined) broker.dispatch({ kind: "set_permission_mode", mode });
}

export function isCounterAcceptable(
  state: IncomingSyncState,
  senderDeviceId: string,
  counter: number,
): boolean {
  const high = state.watermark.get(senderDeviceId) ?? 0;
  if (counter > high) return true;
  return counter > high - REORDER_WINDOW;
}

export function applyIncomingRow(ev: Record<string, unknown>, deps: IncomingRowDeps): void {
  const { device, session, sessionKey, broker, state } = deps;
  const sessionId = deps.sessionId ?? session.id;
  const ts = typeof ev.ts === "string" ? ev.ts : null;
  if (ts && (!state.cursorTs || ts > state.cursorTs)) state.cursorTs = ts;

  if (!isSyncableEvent(ev)) return;
  const eventType = ev.type as string;
  const senderDeviceId = ev.sender_device_id as string | undefined;
  if (!senderDeviceId || senderDeviceId === device.id) return;
  const payload = ev.payload as { c?: number; n?: string; ct?: string; v?: number };
  const counter = payload.c;
  if (!counter) return;

  const dedupeKey = `${senderDeviceId}:${counter}`;
  if (state.processed.has(dedupeKey)) return;
  if (!isCounterAcceptable(state, senderDeviceId, counter)) return;

  try {
    const ratchetKey = ratchetKeyFor(state.ratchet, sessionKey, senderDeviceId, counter);
    const plaintextBytes = decryptEvent({
      ratchetKey,
      sessionId,
      eventType,
      senderDeviceId,
      envelope: {
        v: (payload.v ?? 1) as 1,
        c: counter,
        n: payload.n ?? "",
        ct: payload.ct ?? "",
      },
    });
    const parsed = JSON.parse(DEC.decode(plaintextBytes));
    applyIncomingEvent({
      eventType,
      parsed,
      session,
      sessionId,
      broker,
      onIncomingMessage: deps.onIncomingMessage,
      onQueuedMessage: deps.onQueuedMessage,
      onCancelQueuedMessage: deps.onCancelQueuedMessage,
    });
    state.processed.add(dedupeKey);
    if (state.processed.size > PROCESSED_EVENT_CAP) {
      const oldest = state.processed.values().next().value;
      if (oldest) state.processed.delete(oldest);
    }
    const high = state.watermark.get(senderDeviceId) ?? 0;
    if (counter > high) state.watermark.set(senderDeviceId, counter);
  } catch (err) {
    process.stderr.write(
      `remote: decrypt failed sender=${senderDeviceId} counter=${counter} type=${eventType} reason=${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

function buildEventsPath(args: {
  sessionId: string;
  deviceId: string;
  after: { ts: string; id: string } | null;
  excludeSelf: boolean;
}): string {
  const query = new URLSearchParams();
  query.set("limit", String(EVENTS_PAGE_LIMIT));
  if (args.excludeSelf) {
    query.set("exclude_sender_device_id", args.deviceId);
  }
  if (args.after) {
    query.set("after_ts", args.after.ts);
    query.set("after_id", args.after.id);
  }
  return `/v1/sessions/${args.sessionId}/events?${query.toString()}`;
}

function overlapAfterCursor(cursorTs: string): { ts: string; id: string } {
  const parsed = Date.parse(cursorTs);
  const ts = Number.isFinite(parsed)
    ? new Date(Math.max(0, parsed - CURSOR_OVERLAP_MS)).toISOString()
    : cursorTs;
  return { ts, id: NIL_UUID };
}

async function fetchEventsPage(args: {
  sessionId: string;
  deviceId: string;
  accessToken: string;
  after: { ts: string; id: string } | null;
  signal?: AbortSignal;
}): Promise<IncomingEventRow[]> {
  const useExclude = excludeSenderSupported;
  try {
    return await cortexFetch<IncomingEventRow[]>(
      buildEventsPath({
        sessionId: args.sessionId,
        deviceId: args.deviceId,
        after: args.after,
        excludeSelf: useExclude,
      }),
      {
        method: "GET",
        token: args.accessToken,
        ...(args.signal ? { signal: args.signal } : {}),
      },
    );
  } catch (err) {
    if (
      useExclude &&
      err instanceof CortexApiError &&
      err.httpStatus === 400 &&
      err.code === "validation_failed"
    ) {
      excludeSenderSupported = false;
      return cortexFetch<IncomingEventRow[]>(
        buildEventsPath({
          sessionId: args.sessionId,
          deviceId: args.deviceId,
          after: args.after,
          excludeSelf: false,
        }),
        {
          method: "GET",
          token: args.accessToken,
          ...(args.signal ? { signal: args.signal } : {}),
        },
      );
    }
    throw err;
  }
}

export async function readIncomingEvents(deps: {
  device: Device;
  session: Session;
  sessionId?: string;
  isLive?: () => boolean;
  signal?: AbortSignal;
  accessToken: string;
  sessionKey: Uint8Array;
  broker: Broker;
  state: IncomingSyncState;
  onIncomingMessage?: IncomingMessageHandler | undefined;
  onQueuedMessage?: QueuedMessageHandler | undefined;
  onCancelQueuedMessage?: CancelQueuedMessageHandler | undefined;
}): Promise<IncomingReadResult> {
  const {
    device,
    session,
    accessToken,
    sessionKey,
    broker,
    state,
    onIncomingMessage,
    onQueuedMessage,
    onCancelQueuedMessage,
  } = deps;
  const sessionId = deps.sessionId ?? session.id;
  const isLive = (): boolean => session.id === sessionId && (deps.isLive ? deps.isLive() : true);
  if (!isLive()) return { kind: "ok", rowsRead: 0 };

  let after = state.cursorTs ? overlapAfterCursor(state.cursorTs) : null;
  let rowsRead = 0;

  try {
    while (true) {
      const events = await fetchEventsPage({
        sessionId,
        deviceId: device.id,
        accessToken,
        after,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (!isLive()) return { kind: "ok", rowsRead };

      const ordered = after === null ? [...events].reverse() : events;
      rowsRead += ordered.length;
      for (const ev of ordered) {
        if (!isLive()) return { kind: "ok", rowsRead };
        if (typeof ev.ts === "string" && (!state.cursorTs || ev.ts > state.cursorTs)) {
          state.cursorTs = ev.ts;
        }
        if (ev.sender_device_id === device.id) continue;
        applyIncomingRow(
          {
            id: ev.id,
            session_id: ev.session_id,
            sender_device_id: ev.sender_device_id,
            type: ev.type,
            payload: ev.payload,
            counter: ev.counter,
            ts: ev.ts,
          },
          {
            device,
            session,
            sessionId,
            sessionKey,
            broker,
            state,
            onIncomingMessage,
            onQueuedMessage,
            onCancelQueuedMessage,
          },
        );
      }

      if (after === null || ordered.length < EVENTS_PAGE_LIMIT) {
        return { kind: "ok", rowsRead };
      }
      const lastRow = ordered[ordered.length - 1];
      if (!lastRow || (lastRow.ts === after.ts && lastRow.id === after.id)) {
        return { kind: "ok", rowsRead };
      }
      after = { ts: lastRow.ts, id: lastRow.id };
    }
  } catch (err) {
    if (!isLive()) return { kind: "ok", rowsRead };
    if (err instanceof CortexApiError) {
      const end = remoteSessionEnd(err.code);
      if (end) return { kind: "ended", end };
      if (err.code === "not_found" || err.httpStatus === 404) return { kind: "not_found" };
      const authStatus = authFailureStatus(
        err.httpStatus || (err.code === "unauthorized" ? 401 : 0),
      );
      if (authStatus !== null) return { kind: "auth", status: authStatus };
      return err.retryAfterMs !== undefined
        ? { kind: "retryable", retryAfterMs: err.retryAfterMs }
        : { kind: "retryable" };
    }
    return { kind: "retryable" };
  }
}

export async function syncIncomingEvents(deps: {
  device: Device;
  session: Session;
  sessionId?: string;
  isLive?: () => boolean;
  signal?: AbortSignal;
  accessToken: string;
  sessionKey: Uint8Array;
  broker: Broker;
  state: IncomingSyncState;
  onIncomingMessage?: IncomingMessageHandler | undefined;
  onQueuedMessage?: QueuedMessageHandler | undefined;
  onCancelQueuedMessage?: CancelQueuedMessageHandler | undefined;
}): Promise<401 | 403 | 404 | RemoteSessionEnd | null> {
  const result = await readIncomingEvents(deps);
  if (result.kind === "not_found") return 404;
  if (result.kind === "ended") return result.end;
  if (result.kind === "auth") return result.status;
  return null;
}
