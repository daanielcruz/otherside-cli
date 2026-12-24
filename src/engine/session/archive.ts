import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { appendRawLine } from "@/engine/session/append.ts";
import { LITE_READ_BYTES, readSessionLite, type SessionLite } from "@/engine/session/lite.ts";
import { scanWholeSessionText } from "@/engine/session/title/store.ts";

const ARCHIVE_LINE_PREFIX = '{"type":"archive"';

/** A session the user put away: hidden from `/resume` until asked for, never deleted. */
export function archiveLine(sessionId: string, archived: boolean): string {
  return JSON.stringify({ type: "archive", archived, sessionId });
}

export async function appendArchiveState(
  path: string,
  sessionId: string,
  archived: boolean,
): Promise<void> {
  await appendRawLine(path, archiveLine(sessionId, archived));
}

/** The state the last archive line in `raw` records; null when there is none. */
export function archivedFromText(raw: string): boolean | null {
  let archived: boolean | null = null;
  for (const line of raw.split("\n")) {
    if (!line.startsWith(ARCHIVE_LINE_PREFIX)) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && "archived" in parsed)
        archived = parsed.archived === true;
    } catch {}
  }
  return archived;
}

export function archivedFromHeadTail(window: SessionLite): boolean {
  return archivedFromText(window.tail) ?? archivedFromText(window.head) ?? false;
}

/**
 * Re-appends the archive line near the end when the session grew past the bounded
 * windows that listing reads, so an archived session stays archived. Runs at the
 * same durable checkpoint as the title restamp.
 */
export async function restampSessionArchive(path: string): Promise<void> {
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(path)).size;
  } catch {
    return;
  }
  if (sizeBytes <= 2 * LITE_READ_BYTES) return;
  const window = await readSessionLite({ path, sizeBytes, buffer: Buffer.alloc(LITE_READ_BYTES) });
  if (window === null || archivedFromHeadTail(window)) return;
  let archived = false;
  await scanWholeSessionText(path, (text) => {
    archived = archivedFromText(text) ?? archived;
  });
  if (archived) await appendArchiveState(path, basename(path, ".jsonl"), true);
}
