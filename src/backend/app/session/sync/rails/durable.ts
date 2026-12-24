import type { Device } from "@/backend/shared/device.ts";
import {
  claimOutgoingCounters,
  type RatchetCacheEntry,
  sendEncryptedEvent,
  sendEncryptedEventBatch,
} from "@/backend/shared/session-crypto.ts";
import { toolLabelFor } from "@/kernel/channels/tool-label.ts";
import { readMcpCallIdentity } from "@/kernel/mcp/protocol/tool-label.ts";
import { getDisplayPath } from "@/kernel/std/fs/paths.ts";
import { shownToolResult } from "@/kernel/std/readable-result.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import type { Session, SessionRecord } from "@/kernel/std/types/session.ts";
import { anchorUuid, commitSyncedThrough, type SyncCursor } from "../cursor.ts";

export {
  applyIncomingEvent,
  applyIncomingRow,
  type CancelQueuedMessageHandler,
  type IncomingMessageHandler,
  type IncomingRowDeps,
  type IncomingSyncState,
  isCounterAcceptable,
  isSyncableEvent,
  type QueuedMessageHandler,
  syncIncomingEvents,
} from "./incoming.ts";

function richResultForSync(result: unknown, meta: ToolResultMeta): Record<string, unknown> {
  const { kind: _kind, ...rest } = meta;
  return { content: typeof result === "string" ? result : "", ...rest };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstLine(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.split("\n")[0]?.trim() ?? "";
}

function wireDisplayPath(filePath: string): string {
  return getDisplayPath(filePath).replaceAll("\\", "/");
}

// One-line label stamped on the wire so the companion renders a clean summary
// instead of falling back to the raw file_path. Returns "" when no useful
// label can be derived — the app's own fallbacks then apply.
export function wireToolCallSummary(toolName: string, args: unknown): string {
  const a = asRecord(args);
  if (!a) return "";
  const filePath = typeof a.file_path === "string" ? a.file_path : "";
  const displayPath = filePath ? wireDisplayPath(filePath) : "";

  switch (toolName) {
    case "Edit":
    case "MultiEdit":
    case "Write":
      return displayPath;
    case "Read": {
      if (!displayPath) return "";
      const pages = typeof a.pages === "string" ? a.pages : "";
      if (pages) return `${displayPath} · pages ${pages}`;
      const offset = typeof a.offset === "number" ? a.offset : undefined;
      const limit = typeof a.limit === "number" ? a.limit : undefined;
      if (offset !== undefined && limit !== undefined) {
        return `${displayPath} · lines ${offset}-${offset + Math.max(0, limit - 1)}`;
      }
      if (offset !== undefined) return `${displayPath} · from line ${offset}`;
      if (limit !== undefined) return `${displayPath} · lines 1-${limit}`;
      return displayPath;
    }
    case "Bash":
      return firstLine(a.command);
    case "WebSearch":
      return typeof a.query === "string" ? a.query : "";
    case "WebFetch":
      return typeof a.url === "string" ? a.url : "";
    case "Agent":
      return typeof a.description === "string" ? a.description : "";
    case "LSP": {
      const op = typeof a.operation === "string" ? a.operation : "";
      const path = typeof a.filePath === "string" ? wireDisplayPath(a.filePath) : "";
      if (op && path) return `${op} ${path}`;
      return op || path;
    }
    default:
      return "";
  }
}

// `display_name` is the title the transcript gives the call, so the companion
// shows the same words; an empty title (a call the transcript hides) is left out.
export function wireToolCallPayload(record: SessionRecord): Record<string, unknown> {
  const toolName = record.tool_name ?? "";
  const mcpIdentity = "mcpIdentity" in record ? readMcpCallIdentity(record.mcpIdentity) : null;
  const displayName = toolLabelFor({
    name: toolName,
    args: record.args,
    ...(mcpIdentity ? { mcpIdentity } : {}),
  });
  return {
    name: toolName,
    ...(displayName ? { display_name: displayName } : {}),
    args: record.args,
    call_id: record.call_id,
    state: "running",
    summary: wireToolCallSummary(toolName, record.args),
  };
}

function lastAssistantMessageIndex(records: readonly SessionRecord[]): number {
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    if (!rec) continue;
    if ("isSidechain" in rec && rec.isSidechain === true) continue;
    if (rec.type === "assistant_message") return i;
  }
  return -1;
}

function encodeOutgoingRecord(
  session: Session,
  idx: number,
  lastAssistantIdx: number,
): { wireType: string; plaintext: string } | null {
  const r = session.records[idx];
  if (!r) return null;
  // Sidechain (subagent/fork) records stay out of the remote stream — the app
  // tracks agent work through the Agent tool card.
  if ("isSidechain" in r && r.isSidechain === true) return null;

  if (r.type === "user_message") {
    if (r.modelOnly) return null;
    if (r.isRemote) {
      if (!r.queueId) return null;
      return {
        wireType: "queued_input_drained",
        plaintext: JSON.stringify({ text: r.content, queueId: r.queueId }),
      };
    }
    return {
      wireType: r.type,
      plaintext: JSON.stringify({
        text: r.content,
        ...(r.inlineImages?.length ? { inlineImages: r.inlineImages } : {}),
        ...(r.queueId ? { queueId: r.queueId } : {}),
      }),
    };
  }
  if (r.type === "assistant_message") {
    return {
      wireType: r.type,
      plaintext: JSON.stringify({ text: r.content, thinking: r.thinking }),
    };
  }
  if (r.type === "tool_call") {
    return { wireType: r.type, plaintext: JSON.stringify(wireToolCallPayload(r)) };
  }
  if (r.type === "tool_result") {
    const shown = shownToolResult(r);
    const resultPayload = r.meta ? richResultForSync(shown, r.meta as ToolResultMeta) : shown;
    return {
      wireType: r.type,
      plaintext: JSON.stringify({
        result: resultPayload,
        is_error: r.is_error,
        call_id: r.call_id,
      }),
    };
  }
  if (r.type === "injection_queued" && r.source === "user") {
    // Skip historical queue entries from turns that already received an assistant reply.
    if (idx < lastAssistantIdx) return null;
    // The app already persisted its own queued input.
    if (r.remotePayload) return null;
    return {
      wireType: "queued_input",
      plaintext: JSON.stringify({
        text: r.text,
        source: r.source,
        ...(r.queueId ? { queueId: r.queueId } : {}),
      }),
    };
  }
  if (r.type === "injection_dequeued") {
    if (idx < lastAssistantIdx) return null;
    return {
      wireType: "queued_input_cancelled",
      plaintext: JSON.stringify({ text: r.text, ...(r.queueId ? { queueId: r.queueId } : {}) }),
    };
  }
  return null;
}

const OUTBOX_BATCH_LIMIT = 25;

export interface OutgoingSyncResult {
  idx: number;
  // How much of the array is delivered so far. The caller holds it and hands
  // it back on the next push.
  cursor: SyncCursor;
  authStatus: 401 | 403 | null;
  retryable?: boolean;
  retryAfterMs?: number;
  // Server refused the insert for a non-duplicate reason (e.g. the sessions
  // row is gone or owned by another account). The cursor must not advance.
  rejected?: string;
}

export async function syncOutgoingEvents(deps: {
  device: Device;
  session: Session;
  sessionId?: string;
  isLive?: () => boolean;
  signal?: AbortSignal;
  userId: string;
  accessToken: string;
  sessionKey: Uint8Array;
  ratchet: Map<string, RatchetCacheEntry>;
  fromIndex: number;
  cursor: SyncCursor;
}): Promise<OutgoingSyncResult> {
  const { device, session, userId, accessToken, sessionKey, ratchet, fromIndex } = deps;
  const sessionId = deps.sessionId ?? session.id;
  const isLive = (): boolean => session.id === sessionId && (deps.isLive ? deps.isLive() : true);
  let cursor = deps.cursor;

  const sendSerial = async (
    items: Array<{ index: number; wireType: string; plaintext: string; counter: number }>,
  ): Promise<OutgoingSyncResult | null> => {
    for (const item of items) {
      if (!isLive()) return { idx: item.index, cursor, authStatus: null };
      try {
        const result = await sendEncryptedEvent({
          device,
          session,
          sessionId,
          userId,
          accessToken,
          sessionKey,
          ratchet,
          eventType: item.wireType,
          plaintext: item.plaintext,
          counter: item.counter,
          ...(deps.signal ? { signal: deps.signal } : {}),
        });
        if (!isLive()) return { idx: item.index, cursor, authStatus: null };
        if (result.kind === "auth") {
          return { idx: item.index, cursor, authStatus: result.status };
        }
        if (result.kind === "rejected") {
          return { idx: item.index, cursor, authStatus: null, rejected: result.detail };
        }
        if (result.kind === "retryable") {
          return {
            idx: item.index,
            cursor,
            authStatus: null,
            retryable: true,
            ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
          };
        }
      } catch {
        return { idx: item.index, cursor, authStatus: null, retryable: true };
      }
      // Persist per delivered event on this path: a crash mid-way must not
      // rewind the cursor behind rows the server already accepted.
      cursor = commitSyncedThrough(session, item.index + 1, cursor, sessionId);
    }
    return null;
  };

  let idx = fromIndex;
  while (idx < session.records.length) {
    if (!isLive()) return { idx, cursor, authStatus: null };
    const lastAssistantIdx = lastAssistantMessageIndex(session.records);
    const first = encodeOutgoingRecord(session, idx, lastAssistantIdx);
    if (!first) {
      idx++;
      continue;
    }
    // Gather a contiguous run of syncable records. The claim names each one,
    // so a serial retry that resumes mid-batch still finds its own counter.
    const encoded = [{ index: idx, ...first }];
    while (encoded.length < OUTBOX_BATCH_LIMIT && idx + encoded.length < session.records.length) {
      const next = encodeOutgoingRecord(session, idx + encoded.length, lastAssistantIdx);
      if (!next) break;
      encoded.push({ index: idx + encoded.length, ...next });
    }
    const counters = claimOutgoingCounters(
      sessionId,
      encoded.map((item) => anchorUuid(session.records[item.index])),
    );
    const items = encoded.map((item, i) => {
      const counter = counters[i];
      if (counter === undefined) throw new Error("counter claim shorter than batch");
      return { ...item, counter };
    });

    if (items.length === 1) {
      const halted = await sendSerial(items);
      if (halted) return halted;
      idx += 1;
      continue;
    }

    let batchResult: Awaited<ReturnType<typeof sendEncryptedEventBatch>>;
    try {
      batchResult = await sendEncryptedEventBatch({
        device,
        session,
        sessionId,
        userId,
        accessToken,
        sessionKey,
        ratchet,
        items: items.map((item) => ({
          eventType: item.wireType,
          plaintext: item.plaintext,
          counter: item.counter,
        })),
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
    } catch {
      return { idx, cursor, authStatus: null, retryable: true };
    }
    if (!isLive()) return { idx, cursor, authStatus: null };
    if (batchResult.kind === "auth") {
      return { idx, cursor, authStatus: batchResult.status };
    }
    if (batchResult.kind === "rejected") {
      return { idx, cursor, authStatus: null, rejected: batchResult.detail };
    }
    if (batchResult.kind === "retryable") {
      return {
        idx,
        cursor,
        authStatus: null,
        retryable: true,
        ...(batchResult.retryAfterMs !== undefined
          ? { retryAfterMs: batchResult.retryAfterMs }
          : {}),
      };
    }
    if (batchResult.kind === "conflict") {
      // The batch insert is atomic, so a 409 means some row already exists
      // and nothing landed. Re-send row by row: the serial path resolves
      // each row as delivered or duplicate individually.
      const halted = await sendSerial(items);
      if (halted) return halted;
      idx += items.length;
      continue;
    }
    idx += items.length;
    cursor = commitSyncedThrough(session, idx, cursor, sessionId);
  }
  return { idx, cursor, authStatus: null };
}
