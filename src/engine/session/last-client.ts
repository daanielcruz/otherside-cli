import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { appendRawLine, appendSessionLine } from "@/engine/session/append.ts";
import { LITE_READ_BYTES, readSessionLite, type SessionLite } from "@/engine/session/lite.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { SESSION_CLIENTS, type SessionClient } from "@/engine/session/registry.ts";
import { scanWholeSessionText } from "@/engine/session/title/store.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** The client that last wrote a turn into a session. */
export interface SessionLastClient {
  readonly client: SessionClient;
  readonly clientName: string | null;
}

const LAST_CLIENT_LINE_PREFIX = '{"type":"last-client"';

let clientName: string | null = null;
/** Sessions this process has already marked since it took them. */
const marked = new Set<string>();

/** The name the ACP client gave at initialize; the terminal has none. */
export function setSessionClientName(name: string | null): void {
  clientName = name;
}

/** This process as a writer: an ACP agent, or the terminal (interactive, print or piped). */
export function thisSessionClient(): SessionLastClient {
  return { client: getRuntimeKind() === "acp" ? "acp" : "terminal", clientName };
}

export function lastClientLine(sessionId: string, writer: SessionLastClient): string {
  return JSON.stringify({ type: "last-client", ...writer, sessionId });
}

/**
 * Marks this process as the session's last writer, once from the turn it first
 * accepts until the session is let go. The line is queued behind the turn's own
 * records, so it always follows the prompt it stands for; a new session holds it
 * with its other lines until its first conversation turn is written.
 */
export function markLastClient(session: Session): void {
  if (marked.has(session.id)) return;
  marked.add(session.id);
  void appendSessionLine(session, lastClientLine(session.id, thisSessionClient())).catch(() => {
    marked.delete(session.id);
  });
}

/** The session was let go: the next turn this process accepts in it marks it again. */
export function forgetLastClientMark(sessionId: string): void {
  marked.delete(sessionId);
}

/** The client the last last-client line in `raw` names; null when there is none. */
export function lastClientFromText(raw: string): SessionLastClient | null {
  let found: SessionLastClient | null = null;
  for (const line of raw.split("\n")) {
    if (!line.startsWith(LAST_CLIENT_LINE_PREFIX)) continue;
    found = lastClientFrom(line) ?? found;
  }
  return found;
}

export function lastClientFromHeadTail(window: SessionLite): SessionLastClient | null {
  return lastClientFromText(window.tail) ?? lastClientFromText(window.head);
}

/**
 * Re-appends the last-client line near the end when the session grew past the
 * bounded windows that listing reads. Runs when a session is let go.
 */
export async function restampLastClient(path: string): Promise<void> {
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(path)).size;
  } catch {
    return;
  }
  if (sizeBytes <= 2 * LITE_READ_BYTES) return;
  const window = await readSessionLite({ path, sizeBytes, buffer: Buffer.alloc(LITE_READ_BYTES) });
  if (window === null || lastClientFromText(window.tail) !== null) return;
  let last: SessionLastClient | null = null;
  await scanWholeSessionText(path, (text) => {
    last = lastClientFromText(text) ?? last;
  });
  if (last !== null) await appendRawLine(path, lastClientLine(basename(path, ".jsonl"), last));
}

function lastClientFrom(line: string): SessionLastClient | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const client = SESSION_CLIENTS.find((kind) => kind === parsed.client);
  if (client === undefined) return null;
  return { client, clientName: typeof parsed.clientName === "string" ? parsed.clientName : null };
}
