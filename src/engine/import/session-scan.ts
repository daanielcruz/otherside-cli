import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { gt } from "@/kernel/std/semver.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  isKnownRecordKind,
  NEWEST_KNOWN_CLIENT_VERSION,
  REQUEST_RECORD_KINDS,
  recordKindName,
} from "./record-kinds.ts";

const READ_CHUNK_BYTES = 1_048_576;
const NEWLINE = 0x0a;

/** Tokens a response used, counted once per response however many lines repeat them. */
export interface ReportedUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/** What one session file holds, from one full pass over its lines. */
export interface SessionScan {
  /** Bytes up to the last complete line: what a copy takes. */
  readonly copyBytes: number;
  /** SHA-256 of those bytes. */
  readonly copySha256: string;
  /** The file ends in a line with no newline: still being written, or torn. */
  readonly incompleteTail: boolean;
  readonly lines: number;
  readonly unreadableLines: number;
  readonly unknownKinds: Readonly<Record<string, number>>;
  readonly clientVersions: readonly string[];
  /** Lines written by a client newer than the newest this module knows. */
  readonly newerVersionLines: number;
  readonly promptImages: number;
  readonly resultImages: number;
  readonly compacted: boolean;
  readonly reasoningSteps: number;
  readonly reasoningWithText: number;
  readonly requestRecords: number;
  readonly rewindSnapshots: number;
  /** Session permission modes other than the default, as recorded. */
  readonly permissionModes: readonly string[];
  readonly reportedCostUsd: number | null;
  readonly usage: ReportedUsage;
  readonly models: readonly string[];
  readonly title: string | null;
  readonly lastActivityAt: string | null;
  /** Plan names the session's records carry. */
  readonly planNames: readonly string[];
}

interface ScanState {
  lines: number;
  unreadableLines: number;
  unknownKinds: Record<string, number>;
  clientVersions: Set<string>;
  newerVersionLines: number;
  promptImages: number;
  resultImages: number;
  compacted: boolean;
  reasoningSteps: number;
  reasoningWithText: number;
  requestRecords: number;
  rewindSnapshots: number;
  permissionModes: Set<string>;
  reportedCostUsd: number | null;
  usage: ReportedUsage;
  countedResponses: Set<string>;
  models: Set<string>;
  aiTitle: string | null;
  customTitle: string | null;
  lastActivityAt: string | null;
  planNames: Set<string>;
}

/** Reads every line of a session file once: counts, kinds, and the hash of what a copy takes. */
export async function scanSessionFile(path: string): Promise<SessionScan> {
  const state = emptyState();
  const hash = createHash("sha256");
  let copyBytes = 0;
  let pending: Buffer[] = [];
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      let start = 0;
      for (;;) {
        const newline = buffer.indexOf(NEWLINE, start);
        if (newline === -1 || newline >= bytesRead) {
          pending.push(Buffer.from(buffer.subarray(start, bytesRead)));
          break;
        }
        const line = Buffer.concat([...pending, buffer.subarray(start, newline + 1)]);
        pending = [];
        hash.update(line);
        copyBytes += line.length;
        visitLine(state, line.subarray(0, line.length - 1).toString("utf8"));
        start = newline + 1;
      }
    }
  } finally {
    await handle.close();
  }
  const tail = Buffer.concat(pending).toString("utf8");
  return {
    copyBytes,
    copySha256: hash.digest("hex"),
    incompleteTail: tail.trim().length > 0,
    ...settle(state),
  };
}

function emptyState(): ScanState {
  return {
    lines: 0,
    unreadableLines: 0,
    unknownKinds: {},
    clientVersions: new Set(),
    newerVersionLines: 0,
    promptImages: 0,
    resultImages: 0,
    compacted: false,
    reasoningSteps: 0,
    reasoningWithText: 0,
    requestRecords: 0,
    rewindSnapshots: 0,
    permissionModes: new Set(),
    reportedCostUsd: null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    countedResponses: new Set(),
    models: new Set(),
    aiTitle: null,
    customTitle: null,
    lastActivityAt: null,
    planNames: new Set(),
  };
}

function settle(
  state: ScanState,
): Omit<SessionScan, "copyBytes" | "copySha256" | "incompleteTail"> {
  return {
    lines: state.lines,
    unreadableLines: state.unreadableLines,
    unknownKinds: state.unknownKinds,
    clientVersions: [...state.clientVersions].sort(),
    newerVersionLines: state.newerVersionLines,
    promptImages: state.promptImages,
    resultImages: state.resultImages,
    compacted: state.compacted,
    reasoningSteps: state.reasoningSteps,
    reasoningWithText: state.reasoningWithText,
    requestRecords: state.requestRecords,
    rewindSnapshots: state.rewindSnapshots,
    permissionModes: [...state.permissionModes].sort(),
    reportedCostUsd: state.reportedCostUsd,
    usage: state.usage,
    models: [...state.models].sort(),
    title: state.customTitle ?? state.aiTitle,
    lastActivityAt: state.lastActivityAt,
    planNames: [...state.planNames].sort(),
  };
}

function visitLine(state: ScanState, text: string): void {
  if (text.trim().length === 0) return;
  state.lines += 1;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    state.unreadableLines += 1;
    return;
  }
  if (!isRecord(parsed)) {
    state.unreadableLines += 1;
    return;
  }
  visitRecord(state, parsed);
}

function visitRecord(state: ScanState, record: Record<string, unknown>): void {
  const kind = recordKindName(record);
  if (kind !== null && !isKnownRecordKind(kind)) {
    state.unknownKinds[kind] = (state.unknownKinds[kind] ?? 0) + 1;
  }
  if (typeof record.version === "string") {
    state.clientVersions.add(record.version);
    if (gt(record.version, NEWEST_KNOWN_CLIENT_VERSION)) state.newerVersionLines += 1;
  }
  if (typeof record.timestamp === "string") state.lastActivityAt = record.timestamp;
  if (typeof record.slug === "string" && record.slug.length > 0) state.planNames.add(record.slug);
  if (typeof record.type === "string" && REQUEST_RECORD_KINDS.has(record.type)) {
    state.requestRecords += 1;
  }
  visitBookkeeping(state, record);
  if (record.type === "user") visitUser(state, record);
  if (record.type === "assistant") visitAssistant(state, record);
}

function visitBookkeeping(state: ScanState, record: Record<string, unknown>): void {
  if (record.type === "system" && record.subtype === "compact_boundary") state.compacted = true;
  if (record.type === "file-history-snapshot" || record.type === "file-history-delta") {
    state.rewindSnapshots += 1;
  }
  if (record.type === "permission-mode") notePermissionMode(state, record.permissionMode);
  if (record.type === "ai-title" && typeof record.aiTitle === "string") {
    state.aiTitle = record.aiTitle;
  }
  if (record.type === "custom-title" && typeof record.customTitle === "string") {
    state.customTitle = record.customTitle;
  }
  if (record.type === "cost-state" && typeof record.totalCostUSD === "number") {
    state.reportedCostUsd = record.totalCostUSD;
  }
}

function notePermissionMode(state: ScanState, mode: unknown): void {
  if (typeof mode === "string" && mode !== "default") state.permissionModes.add(mode);
}

function visitUser(state: ScanState, record: Record<string, unknown>): void {
  notePermissionMode(state, record.permissionMode);
  const content = isRecord(record.message) ? record.message.content : undefined;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "image") state.promptImages += 1;
    if (block.type === "tool_result" && Array.isArray(block.content)) {
      state.resultImages += block.content.filter(
        (inner) => isRecord(inner) && inner.type === "image",
      ).length;
    }
  }
}

function visitAssistant(state: ScanState, record: Record<string, unknown>): void {
  const message = isRecord(record.message) ? record.message : null;
  if (message === null) return;
  if (typeof message.model === "string" && !message.model.startsWith("<")) {
    state.models.add(message.model);
  }
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isRecord(block) || block.type !== "thinking") continue;
    state.reasoningSteps += 1;
    if (typeof block.thinking === "string" && block.thinking.trim().length > 0) {
      state.reasoningWithText += 1;
    }
  }
  const responseId = typeof message.id === "string" ? message.id : null;
  if (responseId === null || state.countedResponses.has(responseId)) return;
  state.countedResponses.add(responseId);
  const usage = isRecord(message.usage) ? message.usage : null;
  if (usage === null) return;
  state.usage.input += tokenCount(usage.input_tokens);
  state.usage.output += tokenCount(usage.output_tokens);
  state.usage.cacheRead += tokenCount(usage.cache_read_input_tokens);
  state.usage.cacheCreation += tokenCount(usage.cache_creation_input_tokens);
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
