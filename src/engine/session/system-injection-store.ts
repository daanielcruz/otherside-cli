import { readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { enqueueWrite } from "./infra.ts";
import { findSessionPath, sessionsRootForCwd } from "./paths.ts";
import {
  type InjectionQueuedRecord,
  lastCompactionBoundaryIndex,
  nowIso,
  type Session,
  type SessionRecord,
} from "./record/index.ts";

const SYSTEM_INJECTIONS_FILE = "system-injections.jsonl";

interface SystemInjectionPlace {
  ts: string;
  /** The last transcript record written before the event; null when none was. */
  afterUuid: string | null;
}

/** An injection the system queued for the model. */
export interface QueuedSystemInjection extends SystemInjectionPlace {
  kind: "queued";
  text: string;
}

/** How the queue's injections left it: carried by a request, or dropped unsent. */
const SYSTEM_INJECTION_CLOSINGS = ["delivered", "withdrawn"] as const;
export type SystemInjectionClosing = (typeof SYSTEM_INJECTION_CLOSINGS)[number];
const SYSTEM_INJECTION_CLOSING_SET: ReadonlySet<string> = new Set(SYSTEM_INJECTION_CLOSINGS);

/** Every injection queued before this event left the queue; none of them is owed again. */
export interface ClosedSystemInjections extends SystemInjectionPlace {
  kind: SystemInjectionClosing;
}

/**
 * A queued injection from a log that recorded no closings. It is placed by the
 * record count when it was queued, in the records of the process that wrote it.
 */
export interface UntrackedSystemInjection {
  kind: "untracked";
  ts: string;
  text: string;
  virtualIndex: number;
}

/** One line of a session's injection log, in the order it happened. */
export type SystemInjectionEvent =
  | QueuedSystemInjection
  | ClosedSystemInjections
  | UntrackedSystemInjection;

export function appendSystemInjection(s: Session, r: InjectionQueuedRecord): Promise<void> {
  return appendSystemInjectionEvent(s, {
    kind: "queued",
    ts: r.ts,
    text: r.text,
    afterUuid: lastRecordUuid(s.records),
  });
}

/** Records that every injection the session queued so far left its queue. */
export function closeSystemInjections(s: Session, kind: SystemInjectionClosing): Promise<void> {
  return appendSystemInjectionEvent(s, {
    kind,
    ts: nowIso(),
    afterUuid: lastRecordUuid(s.records),
  });
}

/**
 * Cuts the session's log back with a rewind about to cut its transcript at `cutAt`;
 * true when events were dropped and the stored log needs the same cut.
 */
export function cutSystemInjectionLog(s: Session, cutAt: number): boolean {
  const kept = systemInjectionsBeforeCut(s.systemInjections, s.records, cutAt);
  if (kept.length === s.systemInjections.length) return false;
  s.systemInjections.splice(0, s.systemInjections.length, ...kept);
  return true;
}

/**
 * Replaces the stored log with the session's own. The snapshot is taken now, so an
 * event appended later lands after it instead of twice.
 */
export function rewriteSystemInjectionLog(s: Session): Promise<void> {
  const path = systemInjectionPathForCwd(s.storageCwd, s.id);
  const content = s.systemInjections.map(serializeSystemInjectionEvent).join("");
  return enqueueWrite(path, async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  });
}

export function loadSystemInjectionsForSession(
  sessionId: string,
  cwd: string,
): SystemInjectionEvent[] {
  const path = systemInjectionPathForSession(sessionId, cwd);
  try {
    return parseSystemInjectionLines(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/**
 * The injections a conversation still owes the model, oldest first: queued since its
 * last compaction and closed by no later event. An event whose record the
 * conversation no longer holds is history a compaction already folded away.
 */
export function pendingSystemInjections(
  events: readonly SystemInjectionEvent[],
  records: readonly SessionRecord[],
): string[] {
  const placement = transcriptPlacement(records);
  const pending: string[] = [];
  for (const event of events) {
    if (isClosing(event)) pending.length = 0;
    else if (isOwed(event, placement)) pending.push(event.text);
  }
  return pending;
}

/**
 * The events that survive cutting the transcript at `cutAt`. An event that followed
 * a removed record goes with it: an injection queued before the cut stays queued,
 * and a delivery made by a request the cut removed is undone.
 */
export function systemInjectionsBeforeCut(
  events: readonly SystemInjectionEvent[],
  records: readonly SessionRecord[],
  cutAt: number,
): SystemInjectionEvent[] {
  const removed = new Set(records.slice(cutAt).map(recordUuid));
  return events.filter((event) =>
    event.kind === "untracked"
      ? event.virtualIndex <= cutAt
      : event.afterUuid === null || !removed.has(event.afterUuid),
  );
}

interface TranscriptPlacement {
  indexByUuid: ReadonlyMap<string, number>;
  boundaryIndex: number;
  recordCount: number;
  /** The last record showing a request went out; every request takes the whole queue. */
  lastRequestIndex: number;
}

function transcriptPlacement(records: readonly SessionRecord[]): TranscriptPlacement {
  const indexByUuid = new Map<string, number>();
  let lastRequestIndex = -1;
  records.forEach((record, index) => {
    const uuid = recordUuid(record);
    if (uuid !== null) indexByUuid.set(uuid, index);
    if (showsRequest(record)) lastRequestIndex = index;
  });
  return {
    indexByUuid,
    boundaryIndex: lastCompactionBoundaryIndex(records),
    recordCount: records.length,
    lastRequestIndex,
  };
}

function isClosing(event: SystemInjectionEvent): event is ClosedSystemInjections {
  return isSystemInjectionClosing(event.kind);
}

function isSystemInjectionClosing(value: unknown): value is SystemInjectionClosing {
  return typeof value === "string" && SYSTEM_INJECTION_CLOSING_SET.has(value);
}

function isOwed(
  event: QueuedSystemInjection | UntrackedSystemInjection,
  placement: TranscriptPlacement,
): boolean {
  if (event.kind === "untracked") {
    // Without closing events, a request after the injection is the proof it went out.
    const followedRecord = event.virtualIndex - 1;
    return (
      followedRecord >= placement.boundaryIndex &&
      event.virtualIndex <= placement.recordCount &&
      placement.lastRequestIndex < event.virtualIndex
    );
  }
  const followedRecord = event.afterUuid === null ? -1 : placement.indexByUuid.get(event.afterUuid);
  return followedRecord !== undefined && followedRecord >= placement.boundaryIndex;
}

/** A typed message, or model output, which only a request that went out produces. */
function showsRequest(record: SessionRecord): boolean {
  if ("isSidechain" in record && record.isSidechain === true) return false;
  if (record.type === "user_message") return record.isMeta !== true;
  return record.type === "assistant_message" || record.type === "tool_call";
}

function recordUuid(record: SessionRecord): string | null {
  return "uuid" in record && typeof record.uuid === "string" ? record.uuid : null;
}

function lastRecordUuid(records: readonly SessionRecord[]): string | null {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    const uuid = record === undefined ? null : recordUuid(record);
    if (uuid !== null) return uuid;
  }
  return null;
}

function appendSystemInjectionEvent(s: Session, event: SystemInjectionEvent): Promise<void> {
  s.pushSystemInjection(event);
  const path = systemInjectionPathForCwd(s.storageCwd, s.id);
  const line = serializeSystemInjectionEvent(event);
  return enqueueWrite(path, async () => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, line, "utf8");
  });
}

function serializeSystemInjectionEvent(event: SystemInjectionEvent): string {
  if (event.kind === "untracked") {
    const { kind: _untracked, ...line } = event;
    return `${JSON.stringify(line)}\n`;
  }
  return `${JSON.stringify(event)}\n`;
}

function systemInjectionPathForSession(sessionId: string, cwd: string): string {
  const sessionPath = findSessionPath(sessionId);
  if (sessionPath !== null) return join(dirname(sessionPath), sessionId, SYSTEM_INJECTIONS_FILE);
  return systemInjectionPathForCwd(cwd, sessionId);
}

function systemInjectionPathForCwd(cwd: string, sessionId: string): string {
  return join(sessionsRootForCwd(cwd), sessionId, SYSTEM_INJECTIONS_FILE);
}

function parseSystemInjectionLines(raw: string): SystemInjectionEvent[] {
  const events: SystemInjectionEvent[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      const event = systemInjectionEventFrom(JSON.parse(line));
      if (event !== null) events.push(event);
    } catch {}
  }
  return events;
}

function systemInjectionEventFrom(value: unknown): SystemInjectionEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const parsed = value as Record<string, unknown>;
  if (typeof parsed.ts !== "string") return null;
  const ts = parsed.ts;
  const text = typeof parsed.text === "string" ? parsed.text : null;
  const afterUuid = typeof parsed.afterUuid === "string" ? parsed.afterUuid : null;
  if (parsed.kind === undefined) {
    if (text === null || typeof parsed.virtualIndex !== "number") return null;
    return { kind: "untracked", ts, text, virtualIndex: parsed.virtualIndex };
  }
  if (parsed.kind === "queued") {
    return text === null ? null : { kind: "queued", ts, text, afterUuid };
  }
  if (isSystemInjectionClosing(parsed.kind)) return { kind: parsed.kind, ts, afterUuid };
  return null;
}
