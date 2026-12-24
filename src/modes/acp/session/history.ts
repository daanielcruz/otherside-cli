import { type FileHandle, open } from "node:fs/promises";
import type { z } from "zod";
import {
  readScheduledTaskFire,
  scheduledTaskFireText,
} from "@/engine/background/cron/fire-record.ts";
import { loopTickFireText, readLoopTick } from "@/engine/background/loop/tick.ts";
import { goalVerdictHeadline, readGoalVerdict } from "@/engine/queue/runtime/goal-verdict.ts";
import {
  isInterruptionMessage,
  TOOL_INTERRUPT_MESSAGE,
} from "@/engine/queue/runtime/interruption-text.ts";
import { readInstructionsLoaded } from "@/engine/queue/runtime/nested-memory.ts";
import { readTurnNotice } from "@/engine/queue/runtime/turn-notice.ts";
import { readCompactionSummaryText } from "@/engine/session/compact/summary-spill.ts";
import { storedSessionStamp } from "@/engine/session/listing.ts";
import { findSessionPath } from "@/engine/session/paths.ts";
import { loadSession } from "@/engine/session/reader.ts";
import {
  type ApiErrorRecord,
  type AttachmentRecord,
  type CompactionMarkRecord,
  isCompactionBoundary,
  recordsFromParsedLine,
  type SessionRecord,
  type UserMessageRecord,
} from "@/engine/session/record/index.ts";
import {
  lineBoundaryAtOrBefore,
  readExactly,
  readLinesBackward,
  readLinesForward,
} from "@/engine/session/transcript/line-window.ts";
import {
  continuesSeam,
  TRANSCRIPT_SEAM_BYTES,
  transcriptSeam,
} from "@/engine/session/transcript/seam.ts";
import {
  listSubagentTranscripts,
  SUBAGENT_ID_PATTERN,
  type SubagentTranscriptEntry,
  subagentTranscriptPath,
} from "@/engine/session/transcript/subagent-index.ts";
import { loadSubagentTranscript } from "@/engine/session/transcript/subagent-transcript.ts";
import { parseLineEnvelope } from "@/engine/session/transcript/truncate.ts";
import {
  readVoiceChat,
  readVoiceChatStarted,
  voiceChatStartedText,
  voiceChatStoppedText,
} from "@/engine/voice/voice-chat.ts";
import { shownToolResult } from "@/kernel/std/readable-result.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { planUpdate } from "@/modes/acp/plan-update.ts";
import { invalidParams } from "@/modes/acp/protocol/errors.ts";
import type { sessionReadParams } from "@/modes/acp/protocol/schema.ts";
import type { ProtocolObject, ProtocolVersion } from "@/modes/acp/protocol/types.ts";
import { toolCallInfo, toolContent } from "@/modes/acp/turn/updates.ts";

export type SessionReadRequest = z.infer<typeof sessionReadParams>;
export type HistoryImages = NonNullable<SessionReadRequest["images"]>;

/** One thing the conversation shows, with an id derived from the record that holds it. */
export interface HistoryItem {
  id: string;
  ts: string;
  update: ProtocolObject;
}

/** Session updates for what no standard update describes. */
export const HISTORY_UPDATE = {
  compaction: "_otherside/compaction",
  notice: "_otherside/notice",
  queuedInput: "_otherside/queued_input",
  turnEnd: "_otherside/turn_end",
  subagent: "_otherside/subagent",
  interrupted: "_otherside/interrupted",
  voiceChat: "_otherside/voice_chat",
} as const;

const OTHERSIDE_UPDATE_PREFIX = "_otherside/";
const DEFAULT_PAGE_ITEMS = 200;
const PAGE_BYTES = 8 * 1024 * 1024;
const OUTLINE_PAGE_BYTES = 64 * 1024 * 1024;
const HEAD_SCAN_BYTES = 65_536;
const OUTLINE_LINE_PREFIXES = ['{"type":"user', '{"type":"system', '{"type":"compaction_mark'];
const FOREIGN_CONVERSATION_TYPES = new Set(["user", "assistant", "summary", "attachment"]);

export function isOthersideUpdate(update: ProtocolObject): boolean {
  return (
    typeof update.sessionUpdate === "string" &&
    update.sessionUpdate.startsWith(OTHERSIDE_UPDATE_PREFIX)
  );
}

export interface HistoryProjectionOptions {
  sessionId: string;
  version: ProtocolVersion;
  cwd?: string | undefined;
  images: HistoryImages;
  /** Reading a subagent transcript, whose records all belong to its own chain. */
  sidechain: boolean;
  /** The read starts at the transcript's first line, so every earlier call is known. */
  fromStart: boolean;
  /** Subagent transcripts by the tool call that started them. */
  subagents: ReadonlyMap<string, readonly SubagentTranscriptEntry[]>;
}

/**
 * Turns transcript lines, in file order, into the items a client shows. Tool results
 * resolve against the calls read before them; a read that starts mid-transcript
 * leaves the presentation of an earlier call to the update the client already holds.
 */
export class HistoryProjection {
  private readonly tools = new Map<string, ProtocolObject>();

  constructor(private readonly options: HistoryProjectionOptions) {}

  line(text: string, offset: number): HistoryItem[] {
    if (text.trim().length === 0) return [];
    const envelope = parseLineEnvelope(text);
    if (!envelope) return [];
    if (envelope.isSidechain === true && !this.options.sidechain) return [];
    const key = typeof envelope.uuid === "string" ? envelope.uuid : `@${offset}`;
    if (envelope.type === "system" && envelope.subtype === "turn_duration")
      return [turnEndItem(key, envelope)];
    return this.records(recordsFromParsedLine(envelope), key);
  }

  records(records: readonly SessionRecord[], key: string): HistoryItem[] {
    const items: HistoryItem[] = [];
    let ordinal = 0;
    for (const record of records) {
      if (!this.options.sidechain && "isSidechain" in record && record.isSidechain) continue;
      const stop = interruptionOf(record);
      if (stop !== null) items.push({ id: `${key}:${ordinal++}`, ts: record.ts, update: stop });
      if ("isMeta" in record && record.isMeta) continue;
      for (const update of this.updates(record, key))
        items.push({ id: `${key}:${ordinal++}`, ts: record.ts, update });
      if (record.type !== "tool_call") continue;
      for (const agent of this.options.subagents.get(record.call_id) ?? [])
        items.push({
          id: `${key}:agent:${agent.agentId}`,
          ts: record.ts,
          update: {
            sessionUpdate: HISTORY_UPDATE.subagent,
            agentId: agent.agentId,
            toolCallId: record.call_id,
            ...(agent.agentType ? { agentType: agent.agentType } : {}),
            ...(agent.provider ? { provider: agent.provider } : {}),
            ...(agent.model ? { model: agent.model } : {}),
            ...agentDescription(record.args),
          },
        });
    }
    return items;
  }

  private updates(record: SessionRecord, key: string): ProtocolObject[] {
    const messageId =
      "uuid" in record && record.uuid ? record.uuid : `${this.options.sessionId}:${key}`;
    switch (record.type) {
      case "user_message":
        return record.modelOnly ? [] : this.userMessage(record, messageId);
      case "assistant_message":
        return [
          ...(record.thinking
            ? [this.chunk("agent_thought_chunk", record.thinking, messageId)]
            : []),
          ...(record.content ? [this.chunk("agent_message_chunk", record.content, messageId)] : []),
        ];
      case "api_error":
        return [
          {
            ...this.chunk("agent_message_chunk", record.content, messageId),
            _meta: { "otherside/error": errorFacts(record) },
          },
        ];
      case "tool_call":
        return [
          this.tool(record.call_id, {
            title: record.tool_name,
            rawInput: record.args,
            status: "pending",
          }),
        ];
      case "tool_result": {
        const shown = shownToolResult(record);
        return [
          this.tool(record.call_id, {
            status: record.is_error ? "failed" : "completed",
            rawOutput: shown,
            content: toolContent(
              typeof shown === "string" ? shown : JSON.stringify(shown),
              record.meta,
              this.options.version,
            ),
          }),
        ];
      }
      case "compaction_mark":
        return [this.compaction(record, key)];
      case "attachment":
        return noticeUpdates(record);
      case "injection_queued":
        return [queuedInput("queued", record.text, record.queueId)];
      case "injection_dequeued":
        return [queuedInput("withdrawn", record.text, record.queueId)];
      case "task_plan":
        return [planUpdate(this.options.version, this.options.sessionId, record.tasks)];
      default:
        return [];
    }
  }

  private chunk(
    kind: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk",
    text: string,
    messageId: string,
  ): ProtocolObject {
    return {
      sessionUpdate: kind,
      content: { type: "text", text },
      ...(this.options.version === 2 ? { messageId } : {}),
    };
  }

  private userMessage(record: UserMessageRecord, messageId: string): ProtocolObject[] {
    const updates: ProtocolObject[] = [];
    if (record.content) updates.push(this.chunk("user_message_chunk", record.content, messageId));
    for (const block of record.modelContent ?? record.inlineImages ?? []) {
      if (block.type !== "image") continue;
      updates.push({
        sessionUpdate: "user_message_chunk",
        ...this.image(block),
        ...(this.options.version === 2 ? { messageId } : {}),
      });
    }
    return updates;
  }

  private image(block: Extract<ContentBlock, { type: "image" }>): ProtocolObject {
    const { data, media_type: mimeType } = block.source;
    if (this.options.images === "inline") return { content: { type: "image", data, mimeType } };
    return {
      content: { type: "image", data: "", mimeType },
      _meta: { "otherside/imageOmitted": { bytes: data.length } },
    };
  }

  private tool(id: string, update: ProtocolObject): ProtocolObject {
    const known = this.tools.get(id);
    const isCall = typeof update.title === "string";
    if (!isCall && known === undefined && !this.options.fromStart)
      return { sessionUpdate: "tool_call_update", toolCallId: id, ...update };
    const info = isCall
      ? toolCallInfo(String(update.title), update.rawInput, this.options.cwd)
      : (known ?? toolCallInfo("Tool", undefined, this.options.cwd));
    this.tools.set(id, info);
    const sessionUpdate =
      this.options.version === 1 && known === undefined ? "tool_call" : "tool_call_update";
    return { sessionUpdate, toolCallId: id, ...info, ...update };
  }

  private compaction(record: CompactionMarkRecord, key: string): ProtocolObject {
    const completed = isCompactionBoundary(record);
    const summary = completed ? readCompactionSummaryText(record.summary_ref) : "";
    const facts = {
      ...(record.trigger ? { trigger: record.trigger } : {}),
      ...(record.preTokens !== undefined ? { preTokens: record.preTokens } : {}),
    };
    return {
      sessionUpdate: this.options.version === 2 ? "compaction_update" : HISTORY_UPDATE.compaction,
      compactionId: record.uuid ?? key,
      status: completed ? "completed" : "failed",
      ...(summary ? { summary: [{ type: "text", text: summary }] } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(Object.keys(facts).length > 0 ? { _meta: { "otherside/compaction": facts } } : {}),
    };
  }
}

/** Where the user stopped the turn: the marker the transcript keeps, shown as an item of its own. */
function interruptionOf(record: SessionRecord): ProtocolObject | null {
  if (record.type !== "user_message" || !record.isMeta) return null;
  if (!isInterruptionMessage(record.content)) return null;
  const during = record.content.trimEnd() === TOOL_INTERRUPT_MESSAGE ? "tool" : "reply";
  return { sessionUpdate: HISTORY_UPDATE.interrupted, during };
}

/** The short description the call that started an agent gave it. */
function agentDescription(args: unknown): ProtocolObject {
  if (args === null || typeof args !== "object") return {};
  const description = (args as Record<string, unknown>).description;
  return typeof description === "string" && description.length > 0 ? { description } : {};
}

function turnEndItem(key: string, envelope: Record<string, unknown>): HistoryItem {
  return {
    id: `${key}:0`,
    ts: typeof envelope.timestamp === "string" ? envelope.timestamp : "",
    update: {
      sessionUpdate: HISTORY_UPDATE.turnEnd,
      ...(typeof envelope.durationMs === "number" ? { durationMs: envelope.durationMs } : {}),
    },
  };
}

function errorFacts(record: ApiErrorRecord): ProtocolObject {
  return {
    error: record.error,
    ...(record.status !== undefined ? { status: record.status } : {}),
    ...(record.provider ? { provider: record.provider } : {}),
    ...(record.model ? { model: record.model } : {}),
  };
}

function queuedInput(
  state: "queued" | "withdrawn",
  text: string,
  queueId?: string,
): ProtocolObject {
  return {
    sessionUpdate: HISTORY_UPDATE.queuedInput,
    state,
    text,
    ...(queueId ? { queueId } : {}),
  };
}

/**
 * A spoken conversation in the history: a notice line when it went live; when it ended, a
 * notice line with how long it lasted and the transcript itself.
 */
export function voiceChatUpdates(record: AttachmentRecord): ProtocolObject[] {
  const started = readVoiceChatStarted(record.attachment);
  if (started) {
    return [
      {
        sessionUpdate: HISTORY_UPDATE.notice,
        notice: "voiceChatStarted",
        text: voiceChatStartedText(started),
        conversationId: started.conversationId,
        provider: started.provider,
        startedAt: started.startedAt,
      },
    ];
  }
  const chat = readVoiceChat(record.attachment);
  if (!chat) return [];
  return [
    {
      sessionUpdate: HISTORY_UPDATE.notice,
      notice: "voiceChatStopped",
      text: voiceChatStoppedText(chat),
      conversationId: chat.conversationId,
      stoppedAt: chat.stoppedAt,
      durationMs: chat.durationMs,
    },
    {
      sessionUpdate: HISTORY_UPDATE.voiceChat,
      conversationId: chat.conversationId,
      provider: chat.provider,
      startedAt: chat.startedAt,
      stoppedAt: chat.stoppedAt,
      durationMs: chat.durationMs,
      cause: chat.cause,
      lines: chat.lines,
    },
  ];
}

function noticeUpdates(record: AttachmentRecord): ProtocolObject[] {
  const notice = (kind: string, text: string, extra: ProtocolObject = {}): ProtocolObject[] => [
    { sessionUpdate: HISTORY_UPDATE.notice, notice: kind, text, ...extra },
  ];
  const voiceChat = voiceChatUpdates(record);
  if (voiceChat.length > 0) return voiceChat;
  const turn = readTurnNotice(record.attachment);
  if (turn) return notice("turn", turn.text, { level: turn.level });
  const verdict = readGoalVerdict(record.attachment);
  if (verdict) return notice("goal", goalVerdictHeadline(verdict), { goal: { ...verdict } });
  const tick = readLoopTick(record.attachment);
  if (tick) return notice("loop", loopTickFireText(tick, new Date(record.ts)));
  if (readScheduledTaskFire(record.attachment))
    return notice("schedule", scheduledTaskFireText(new Date(record.ts)));
  const loaded = readInstructionsLoaded(record.attachment);
  if (loaded) return notice("instructions", loaded.displayPath, { path: loaded.path });
  return [];
}

interface OpenTranscript {
  handle: FileHandle;
  size: number;
  native: boolean;
  cwd: string | null;
  sessionPath: string;
}

async function openTranscript(sessionId: string, agentId?: string): Promise<OpenTranscript> {
  const sessionPath = findSessionPath(sessionId);
  if (sessionPath === null) invalidParams(`Session '${sessionId}' was not found.`);
  if (agentId !== undefined && !SUBAGENT_ID_PATTERN.test(agentId))
    invalidParams(`'${agentId}' is not an agent id.`);
  const path = agentId ? subagentTranscriptPath(sessionPath, sessionId, agentId) : sessionPath;
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch {
    invalidParams(`Agent '${agentId}' has no transcript in session '${sessionId}'.`);
  }
  try {
    const { size } = await handle.stat();
    const head = await transcriptHead(handle, size);
    const cwd = agentId ? await sessionHeadCwd(sessionPath) : head.cwd;
    return { handle, size, native: head.native, cwd, sessionPath };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Whether the transcript is otherside's own, read in file order, and the directory it names first. */
async function transcriptHead(
  handle: FileHandle,
  size: number,
): Promise<{ native: boolean; cwd: string | null }> {
  let native: boolean | null = null;
  let cwd: string | null = null;
  await readLinesForward(handle, { from: 0, until: Math.min(size, HEAD_SCAN_BYTES) }, (line) => {
    const envelope = parseLineEnvelope(line.toString("utf8"));
    if (!envelope) return true;
    if (cwd === null && typeof envelope.cwd === "string" && envelope.cwd) cwd = envelope.cwd;
    if (native === null && "_os" in envelope) native = true;
    if (native === null && FOREIGN_CONVERSATION_TYPES.has(String(envelope.type))) native = false;
    return native === null || cwd === null;
  });
  return { native: native ?? true, cwd };
}

async function sessionHeadCwd(sessionPath: string): Promise<string | null> {
  const handle = await open(sessionPath, "r");
  try {
    return (await transcriptHead(handle, (await handle.stat()).size)).cwd;
  } finally {
    await handle.close();
  }
}

async function subagentsByCall(
  sessionPath: string,
  sessionId: string,
): Promise<{ entries: SubagentTranscriptEntry[]; byCall: Map<string, SubagentTranscriptEntry[]> }> {
  const entries = await listSubagentTranscripts(sessionPath, sessionId);
  const byCall = new Map<string, SubagentTranscriptEntry[]>();
  for (const entry of entries) {
    if (!entry.parentToolCallId) continue;
    byCall.set(entry.parentToolCallId, [...(byCall.get(entry.parentToolCallId) ?? []), entry]);
  }
  return { entries, byCall };
}

interface PageLimits {
  items: number;
  bytes: number;
  outline: boolean;
}

interface Page {
  items: HistoryItem[];
  next: number;
  full: boolean;
}

/** Projects the lines from `from` until `until`, stopping once the page holds enough. */
async function readPage(
  transcript: OpenTranscript,
  projection: HistoryProjection,
  window: { from: number; until: number },
  limits: PageLimits,
): Promise<Page> {
  const items: HistoryItem[] = [];
  let full = false;
  const next = await readLinesForward(transcript.handle, window, (line, offset) => {
    for (const item of lineItems(projection, line, offset, limits.outline)) items.push(item);
    full = items.length >= limits.items || offset + line.length - window.from >= limits.bytes;
    return !full;
  });
  return { items, next, full };
}

function lineItems(
  projection: HistoryProjection,
  line: Buffer,
  offset: number,
  outline: boolean,
): HistoryItem[] {
  if (!outline) return projection.line(line.toString("utf8"), offset);
  if (!OUTLINE_LINE_PREFIXES.some((prefix) => startsWithText(line, prefix))) return [];
  return projection.line(line.toString("utf8"), offset).filter(isOutlineItem);
}

function startsWithText(line: Buffer, prefix: string): boolean {
  return line.length >= prefix.length && line.toString("latin1", 0, prefix.length) === prefix;
}

function isOutlineItem(item: HistoryItem): boolean {
  const { update } = item;
  if (update.sessionUpdate === "compaction_update") return true;
  if (update.sessionUpdate === HISTORY_UPDATE.compaction) return true;
  return (
    update.sessionUpdate === "user_message_chunk" &&
    typeof update.content === "object" &&
    update.content !== null &&
    "type" in update.content &&
    update.content.type === "text"
  );
}

/** The start of the earliest line a page ending at `before` holds. */
async function pageStartBefore(
  transcript: OpenTranscript,
  options: Omit<HistoryProjectionOptions, "fromStart">,
  before: number,
  limits: PageLimits,
): Promise<number> {
  const counter = new HistoryProjection({ ...options, fromStart: false });
  let count = 0;
  return readLinesBackward(transcript.handle, before, (line, offset) => {
    count += lineItems(counter, line, offset, limits.outline).length;
    return count < limits.items && before - offset < limits.bytes;
  });
}

async function seamAt(handle: FileHandle, position: number): Promise<string> {
  const length = Math.min(position, TRANSCRIPT_SEAM_BYTES);
  const bytes = Buffer.allocUnsafe(length);
  await readExactly(handle, bytes, position - length);
  return Buffer.from(transcriptSeam(bytes)).toString("base64url");
}

async function continuesAt(
  handle: FileHandle,
  size: number,
  after: { bytes: number; seam: string },
): Promise<boolean> {
  if (after.bytes > size) return false;
  const seam = Buffer.from(after.seam, "base64url");
  if (seam.length !== Math.min(after.bytes, TRANSCRIPT_SEAM_BYTES)) return false;
  const bytes = Buffer.allocUnsafe(seam.length);
  const read = await readExactly(handle, bytes, after.bytes - seam.length);
  return read === seam.length && continuesSeam(bytes, seam);
}

/** Answers `_otherside/session_read`: one page of a transcript, read without opening its session. */
export async function readSessionHistory(
  request: SessionReadRequest,
  version: ProtocolVersion,
): Promise<ProtocolObject> {
  const transcript = await openTranscript(request.sessionId, request.agentId);
  try {
    const { entries, byCall } = await subagentsByCall(transcript.sessionPath, request.sessionId);
    const options = {
      sessionId: request.sessionId,
      version,
      cwd: transcript.cwd ?? undefined,
      images: request.images ?? "omit",
      sidechain: request.agentId !== undefined,
      subagents: byCall,
    };
    const session = {
      sessionId: request.sessionId,
      ...(request.agentId ? { agentId: request.agentId } : {}),
      cwd: transcript.cwd,
      // Where `session/resume` continues it, which `cwd` (where it started) stops naming once it moved.
      resumeCwd: (await storedSessionStamp(transcript.sessionPath))?.cwd ?? null,
      bytes: transcript.size,
      subagents: entries,
    };
    const page = transcript.native
      ? await readNativePage(transcript, request, options)
      : await readForeignPage(transcript, request, options);
    return {
      reset: page.reset,
      items: page.items,
      next: { bytes: page.next, seam: await seamAt(transcript.handle, page.next) },
      before: page.start > 0 ? { bytes: page.start } : null,
      end: page.end,
      session,
    };
  } finally {
    await transcript.handle.close();
  }
}

interface ReadPage {
  reset: boolean;
  items: HistoryItem[];
  start: number;
  next: number;
  end: boolean;
}

async function readNativePage(
  transcript: OpenTranscript,
  request: SessionReadRequest,
  options: Omit<HistoryProjectionOptions, "fromStart">,
): Promise<ReadPage> {
  const outline = request.outline === true;
  const limits = {
    items: request.limit ?? DEFAULT_PAGE_ITEMS,
    bytes: outline ? OUTLINE_PAGE_BYTES : PAGE_BYTES,
    outline,
  };
  if (request.before !== undefined) {
    const until = await lineBoundaryAtOrBefore(
      transcript.handle,
      Math.min(request.before.bytes, transcript.size),
    );
    const start = await pageStartBefore(transcript, options, until, limits);
    const projection = new HistoryProjection({ ...options, fromStart: start === 0 });
    const page = await readPage(
      transcript,
      projection,
      { from: start, until },
      {
        ...limits,
        items: Number.POSITIVE_INFINITY,
        bytes: Number.POSITIVE_INFINITY,
      },
    );
    const last = await lineBoundaryAtOrBefore(transcript.handle, transcript.size);
    return { reset: false, items: page.items, start, next: until, end: until === last };
  }
  const reset =
    request.after !== undefined &&
    !(await continuesAt(transcript.handle, transcript.size, request.after));
  const start = reset || request.after === undefined ? 0 : request.after.bytes;
  const projection = new HistoryProjection({ ...options, fromStart: start === 0 });
  const page = await readPage(
    transcript,
    projection,
    { from: start, until: transcript.size },
    limits,
  );
  return {
    reset,
    items: page.items,
    start,
    next: page.next,
    end: !page.full || page.next === transcript.size,
  };
}

/** A transcript from another client rebuilds its active chain from every line, so it is one page. */
async function readForeignPage(
  transcript: OpenTranscript,
  request: SessionReadRequest,
  options: Omit<HistoryProjectionOptions, "fromStart">,
): Promise<ReadPage> {
  const unchanged =
    request.after !== undefined &&
    request.after.bytes === transcript.size &&
    (await continuesAt(transcript.handle, transcript.size, request.after));
  if (unchanged)
    return { reset: false, items: [], start: transcript.size, next: transcript.size, end: true };
  const records =
    request.agentId && transcript.cwd
      ? await loadSubagentTranscript({
          cwd: transcript.cwd,
          sessionId: request.sessionId,
          forkId: request.agentId,
        })
      : await loadSession(request.sessionId);
  const projection = new HistoryProjection({ ...options, fromStart: true });
  const items = foreignItems(projection, records).filter(
    (item) => request.outline !== true || isOutlineItem(item),
  );
  return { reset: request.after !== undefined, items, start: 0, next: transcript.size, end: true };
}

function foreignItems(
  projection: HistoryProjection,
  records: readonly SessionRecord[],
): HistoryItem[] {
  const items: HistoryItem[] = [];
  let index = 0;
  while (index < records.length) {
    const first = records[index];
    if (first === undefined) break;
    const uuid = "uuid" in first ? first.uuid : undefined;
    let end = index + 1;
    while (uuid && end < records.length && recordUuid(records[end]) === uuid) end += 1;
    items.push(...projection.records(records.slice(index, end), uuid ?? `#${index}`));
    index = end;
  }
  return items;
}

function recordUuid(record: SessionRecord | undefined): string | undefined {
  return record && "uuid" in record ? record.uuid : undefined;
}

/**
 * Projects a whole main transcript in order, as `session/load` replays it, handing
 * each item over before the next page is read.
 */
export async function forEachHistoryItem(
  options: {
    sessionId: string;
    version: ProtocolVersion;
    cwd?: string | undefined;
    images: HistoryImages;
  },
  visit: (item: HistoryItem) => Promise<void>,
): Promise<void> {
  const transcript = await openTranscript(options.sessionId);
  try {
    const { byCall } = await subagentsByCall(transcript.sessionPath, options.sessionId);
    const projection = new HistoryProjection({
      ...options,
      sidechain: false,
      fromStart: true,
      subagents: byCall,
    });
    if (!transcript.native) {
      for (const item of foreignItems(projection, await loadSession(options.sessionId)))
        await visit(item);
      return;
    }
    let from = 0;
    while (from < transcript.size) {
      const page = await readPage(
        transcript,
        projection,
        { from, until: transcript.size },
        {
          items: DEFAULT_PAGE_ITEMS,
          bytes: PAGE_BYTES,
          outline: false,
        },
      );
      for (const item of page.items) await visit(item);
      if (!page.full) return;
      from = page.next;
    }
  } finally {
    await transcript.handle.close();
  }
}
