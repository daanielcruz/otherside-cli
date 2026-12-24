import { open, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readExactly } from "./line-window.ts";

/** A subagent transcript beside a session file, and the tool call that started it. */
export interface SubagentTranscriptEntry {
  agentId: string;
  parentToolCallId?: string;
  agentType?: string;
  /** The provider and model the agent began on, as its first record names them. */
  provider?: string;
  model?: string;
}

export const SUBAGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const AGENT_FILE_PATTERN = /^agent-([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;
/** The first record's envelope and sidecar name the spawning call well before its prompt. */
const HEAD_BYTES = 8192;
const MAX_REMEMBERED_HEADS = 4096;
const PARENT_CALL_FIELD = /"parentToolCallId":"([^"\\]+)"/;
const AGENT_TYPE_FIELD = /"agentId":"([^"\\]+)"/;
const PROVIDER_FIELD = /"provider":"([^"\\]+)"/;
const MODEL_FIELD = /"model":"([^"\\]+)"/;

type TranscriptHead = Omit<SubagentTranscriptEntry, "agentId">;

// A transcript's first line never changes once written, so its head is read once per process.
const heads = new Map<string, TranscriptHead>();

export function subagentTranscriptPath(
  sessionPath: string,
  sessionId: string,
  agentId: string,
): string {
  return join(subagentsDir(sessionPath, sessionId), `agent-${agentId}.jsonl`);
}

/** The subagent transcripts a session has, ordered by agent id. */
export async function listSubagentTranscripts(
  sessionPath: string,
  sessionId: string,
): Promise<SubagentTranscriptEntry[]> {
  const dir = subagentsDir(sessionPath, sessionId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const entries: SubagentTranscriptEntry[] = [];
  for (const name of names.sort()) {
    const agentId = AGENT_FILE_PATTERN.exec(name)?.[1];
    if (agentId === undefined) continue;
    entries.push({ agentId, ...(await transcriptHead(join(dir, name))) });
  }
  return entries;
}

function subagentsDir(sessionPath: string, sessionId: string): string {
  return join(dirname(sessionPath), sessionId, "subagents");
}

async function transcriptHead(path: string): Promise<TranscriptHead> {
  const known = heads.get(path);
  if (known !== undefined) return known;
  const buffer = Buffer.allocUnsafe(HEAD_BYTES);
  let bytesRead: number;
  try {
    const handle = await open(path, "r");
    try {
      bytesRead = await readExactly(handle, buffer, 0);
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
  const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
  const firstLine = buffer.subarray(0, newline === -1 ? bytesRead : newline).toString("utf8");
  const parentToolCallId = PARENT_CALL_FIELD.exec(firstLine)?.[1];
  const agentType = AGENT_TYPE_FIELD.exec(firstLine)?.[1];
  const provider = PROVIDER_FIELD.exec(firstLine)?.[1];
  const model = MODEL_FIELD.exec(firstLine)?.[1];
  const head: TranscriptHead = {
    ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
    ...(agentType !== undefined ? { agentType } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
  if (newline !== -1 || bytesRead === HEAD_BYTES) remember(path, head);
  return head;
}

function remember(path: string, head: TranscriptHead): void {
  if (heads.size >= MAX_REMEMBERED_HEADS) heads.clear();
  heads.set(path, head);
}
