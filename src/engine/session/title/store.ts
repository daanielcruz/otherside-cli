import { open, stat } from "node:fs/promises";
import { basename } from "node:path";
import { LITE_READ_BYTES, readSessionLite, readSessionLiteSync } from "@/engine/session/lite.ts";
import { findSessionPath, sessionPathForCwd } from "@/engine/session/paths.ts";
import { appendRawLine } from "@/engine/session/persist.ts";

export interface SessionTitles {
  customTitle?: string;
  aiTitle?: string;
}

export function aiTitleLine(sessionId: string, aiTitle: string): string {
  return JSON.stringify({ type: "ai-title", aiTitle, sessionId });
}

export function customTitleLine(sessionId: string, customTitle: string): string {
  return JSON.stringify({ type: "custom-title", customTitle, sessionId });
}

export function isTitleLine(line: string): boolean {
  return line.startsWith('{"type":"ai-title"') || line.startsWith('{"type":"custom-title"');
}

// Sessions a whole-file scan found without a title, so a restamp does not scan them again
// until this process writes them one.
const untitledSessions = new Set<string>();

// The names this process gave sessions or read for them: a long conversation pushes the
// title line out of the window an exit has time to read.
const knownCustomTitles = new Map<string, string>();

export async function appendAiTitle(cwd: string, sessionId: string, title: string): Promise<void> {
  const path = sessionPathForCwd(cwd, sessionId);
  untitledSessions.delete(sessionId);
  await appendRawLine(path, aiTitleLine(sessionId, title));
}

export async function appendCustomTitleToPath(
  path: string,
  sessionId: string,
  title: string,
): Promise<void> {
  untitledSessions.delete(sessionId);
  knownCustomTitles.set(sessionId, title);
  await appendRawLine(path, customTitleLine(sessionId, title));
}

export function displayTitleFrom(titles: SessionTitles): string | undefined {
  return titles.customTitle || titles.aiTitle || undefined;
}

export async function loadSessionTitle(id: string): Promise<string | null> {
  const titles = await loadSessionTitles(id);
  if (titles === null) return null;
  return displayTitleFrom(titles) ?? null;
}

/**
 * A resumed session never re-titles: generation keys off the first real user
 * message, and a resumed conversation is already past it. The persisted title
 * (if any) is loaded for display; its absence does not reopen generation.
 * A giant session can bury its title lines beyond the bounded head/tail
 * windows — the restamp re-appends the true title near EOF (curing the file
 * for every later read) and the reread picks it up.
 */
export function seedResumedSessionTitle(
  sink: { setTitle(title: string | null): void; setAttempted(attempted: boolean): void },
  sessionId: string,
  stillCurrent: () => boolean,
): void {
  sink.setAttempted(true);
  sink.setTitle(null);
  void (async () => {
    const title = await loadSessionTitle(sessionId);
    if (!stillCurrent()) return;
    if (title !== null) {
      sink.setTitle(title);
      return;
    }
    const path = findSessionPath(sessionId);
    if (path === null) return;
    await restampSessionTitles(path);
    if (!stillCurrent()) return;
    const restamped = await loadSessionTitle(sessionId);
    if (restamped !== null && stillCurrent()) sink.setTitle(restamped);
  })();
}

/**
 * The user-assigned title only (via /rename) — never the auto-generated
 * aiTitle. Gates that treat a titled session as deliberately marked (e.g.
 * keep-worktree-on-exit) key on this, or every auto-titled session trips them.
 */
export async function loadCustomSessionTitle(id: string): Promise<string | null> {
  const titles = await loadSessionTitles(id);
  return titles?.customTitle ?? null;
}

/** The user-assigned title, read without yielding from the session's own file. */
export function customSessionTitleAtExit(path: string): string | null {
  const lite = readSessionLiteSync(path);
  const written = lite === null ? undefined : titlesFromHeadTail(lite).customTitle;
  return written ?? knownCustomTitles.get(basename(path, ".jsonl")) ?? null;
}

async function loadSessionTitles(id: string): Promise<SessionTitles | null> {
  const path = findSessionPath(id);
  if (path === null) return null;
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(path)).size;
  } catch {
    return null;
  }
  const lite = await readSessionLite({ path, sizeBytes, buffer: Buffer.alloc(LITE_READ_BYTES) });
  if (lite === null) return null;
  const titles = titlesFromHeadTail(lite);
  if (titles.customTitle !== undefined) knownCustomTitles.set(id, titles.customTitle);
  return titles;
}

export function titlesFromText(raw: string): SessionTitles {
  const out: SessionTitles = {};
  const customTitle = lastJsonStringField(raw, "customTitle");
  const aiTitle = lastJsonStringField(raw, "aiTitle");
  if (customTitle !== null) out.customTitle = customTitle;
  if (aiTitle !== null) out.aiTitle = aiTitle;
  return out;
}

export function titlesFromHeadTail(slices: { head: string; tail: string }): SessionTitles {
  const headTitles = titlesFromText(slices.head);
  const tailTitles = titlesFromText(slices.tail);
  const out: SessionTitles = {};
  const customTitle = tailTitles.customTitle ?? headTitles.customTitle;
  const aiTitle = tailTitles.aiTitle ?? headTitles.aiTitle;
  if (customTitle !== undefined) out.customTitle = customTitle;
  if (aiTitle !== undefined) out.aiTitle = aiTitle;
  return out;
}

/**
 * Re-appends the session's title near EOF once its last title line has left the tail
 * window, so listing reads it however long the session grows. A rename wins over a
 * generated title. Runs at durable checkpoints (turn end of a held session, compaction,
 * session exit), never on the list/read path; the whole file is scanned only when the
 * tail holds no title.
 */
export async function restampSessionTitles(path: string): Promise<void> {
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(path)).size;
  } catch {
    return;
  }
  if (sizeBytes <= 2 * LITE_READ_BYTES) return;
  const sessionId = basename(path, ".jsonl");
  if (untitledSessions.has(sessionId)) return;
  const lite = await readSessionLite({ path, sizeBytes, buffer: Buffer.alloc(LITE_READ_BYTES) });
  if (lite === null) return;
  const visible = titlesFromText(lite.tail);
  if (visible.customTitle !== undefined || visible.aiTitle !== undefined) return;
  const truth = await scanTitlesWholeFile(path);
  if (truth.customTitle !== undefined) {
    await appendRawLine(path, customTitleLine(sessionId, truth.customTitle));
  } else if (truth.aiTitle !== undefined) {
    await appendRawLine(path, aiTitleLine(sessionId, truth.aiTitle));
  } else {
    untitledSessions.add(sessionId);
  }
}

async function scanTitlesWholeFile(path: string): Promise<SessionTitles> {
  const titles: SessionTitles = {};
  await scanWholeSessionText(path, (text) => {
    const found = titlesFromText(text);
    if (found.customTitle !== undefined) titles.customTitle = found.customTitle;
    if (found.aiTitle !== undefined) titles.aiTitle = found.aiTitle;
  });
  return titles;
}

// Whole-file scan in bounded chunks, handing over whole lines in file order. The
// carry stays a Buffer so a chunk boundary can never split a UTF-8 sequence inside
// a value; only complete lines are decoded.
export async function scanWholeSessionText(
  path: string,
  visit: (text: string) => void,
): Promise<void> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let carry: Buffer = Buffer.alloc(0);
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(
        chunk,
        0,
        Math.min(chunk.length, size - position),
        position,
      );
      if (bytesRead === 0) break;
      position += bytesRead;
      const combined = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      const lastNewline = combined.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        carry = Buffer.from(combined);
        continue;
      }
      visit(combined.subarray(0, lastNewline + 1).toString("utf8"));
      carry = Buffer.from(combined.subarray(lastNewline + 1));
    }
    if (carry.length > 0) visit(carry.toString("utf8"));
  } finally {
    await handle.close();
  }
}

function lastJsonStringField(raw: string, field: string): string | null {
  const re = new RegExp(`"${field}":"((?:[^"\\\\]|\\\\.)*)"`, "g");
  let last: string | null = null;
  let match = re.exec(raw);
  while (match !== null) {
    last = match[1] ?? null;
    match = re.exec(raw);
  }
  if (last === null) return null;
  try {
    return JSON.parse(`"${last}"`) as string;
  } catch {
    return null;
  }
}
