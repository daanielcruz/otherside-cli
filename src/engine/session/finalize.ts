import { closeSync, existsSync, mkdirSync, openSync, readSync, unlinkSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import { clearSessionState as clearCodexSessionState } from "@/engine/providers/codex/transport/state.ts";
import { closeAllSockets as closeCodexSockets } from "@/engine/providers/codex/transport/ws-socket-pool.ts";
import { discardMetaMessages } from "@/engine/queue/meta-messages.ts";
import { restampSessionArchive } from "@/engine/session/archive.ts";
import {
  enqueueWrite,
  invalidateOffsetIndex,
  offsetIndexForAppend,
  recordAppendedLine,
  releaseSessionForkChains,
} from "@/engine/session/infra.ts";
import { restampLastClient } from "@/engine/session/last-client.ts";
import { forgetPromptPositions } from "@/engine/session/prompt-position.ts";
import { customSessionTitleAtExit, restampSessionTitles } from "@/engine/session/title/store.ts";
import { clearReadStateForScope, MAIN_SCOPE } from "@/engine/tools/builtins/read/state.ts";
import { clearAssembledTurn } from "@/engine/translator/assembled.ts";
import { clearSessionOpening } from "@/engine/translator/opening.ts";
import { shutdownAll as shutdownAllLspServers } from "@/kernel/lsp/client.ts";
import { closeAllClients } from "@/kernel/mcp/client/registry.ts";
import { evictFileHistoryCache } from "@/kernel/storage/file-history.ts";
import { sessionPathForCwd } from "./paths.ts";
import { appendRecord, recordsFromLines } from "./persist.ts";
import { isMessageRecord, type Session, type SessionMetaRecord } from "./record/index.ts";
import { hasMessageRecords, resumeExitText } from "./resume.ts";
import { detachSessionWorktreeHost, latchedWorktreeName } from "./worktree.ts";

const OBVIOUSLY_NONEMPTY_BYTES = 64 * 1024;

export function cleanupSessionHeapState(sessionId: string, cwd: string): void {
  clearReadStateForScope(MAIN_SCOPE);
  clearReadStateForScope(sessionId);
  clearAssembledTurn(sessionId);
  clearSessionOpening(sessionId);
  releaseSessionForkChains(sessionId);
  evictFileHistoryCache(sessionId);
  clearCodexSessionState(sessionId);
  discardMetaMessages(sessionId);
  forgetPromptPositions(sessionId);
  invalidateOffsetIndex(sessionPathForCwd(cwd, sessionId));
}

/**
 * How to come back to a session that is ending, or null when it leaves nothing to come
 * back to. Never yields: it is written before the teardown starts.
 */
export function sessionFarewell(s: Session): string | null {
  const path = sessionPathForCwd(s.storageCwd, s.id);
  if (!existsSync(path)) return null;
  if (!hasMessageRecords(s) && !fileHasMessageRecords(path)) return null;
  return resumeExitText(s.id, "otherside", latchedWorktreeName(), customSessionTitleAtExit(path));
}

export async function finalizeSession(s: Session): Promise<void> {
  try {
    const path = sessionPathForCwd(s.storageCwd, s.id);
    if (!hasMessageRecords(s)) {
      if (!fileHasMessageRecords(path)) {
        try {
          unlinkSync(path);
        } catch {}
      }
      return;
    }
    if (s.pendingMeta) {
      const lastMeta = lastSessionMeta(s);
      const isDuplicate =
        lastMeta?.type === "session_meta" &&
        lastMeta.provider === s.pendingMeta.provider &&
        lastMeta.model === s.pendingMeta.model &&
        lastMeta.effort === s.pendingMeta.effort &&
        lastMeta.fastMode === s.pendingMeta.fastMode;
      if (!isDuplicate) {
        try {
          await appendRecord(s, s.pendingMeta);
        } catch {}
      }
      s.pendingMeta = null;
    }
    const lastPrompt = lastUserPrompt(s);
    if (lastPrompt === null) return;
    if (!existsSync(dirname(path))) {
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        return;
      }
    }
    const entry = { type: "last-prompt", sessionId: s.id, lastPrompt };
    const line = `${JSON.stringify(entry)}\n`;
    try {
      await enqueueWrite(path, async () => {
        const index = await offsetIndexForAppend(path);
        await appendFile(path, line, "utf8");
        recordAppendedLine(index, null, Buffer.byteLength(line, "utf8"));
      });
    } catch {}
    try {
      await restampSessionTitles(path);
      await restampSessionArchive(path);
      await restampLastClient(path);
    } catch {}
  } finally {
    cleanupSessionHeapState(s.id, s.storageCwd);
    detachSessionWorktreeHost(s.id);
    closeCodexSockets();
    await closeAllClients();
    shutdownAllLspServers();
  }
}

/**
 * A transcript past the head budget counts as non-empty without parsing; only
 * the head bytes are read, so a multi-hundred-MB transcript never lands in the
 * heap just to answer "is this file worth keeping".
 */
function fileHasMessageRecords(path: string): boolean {
  try {
    const file = openSync(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(OBVIOUSLY_NONEMPTY_BYTES + 1);
      let filled = 0;
      while (filled < buffer.length) {
        const bytesRead = readSync(file, buffer, filled, buffer.length - filled, filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled > OBVIOUSLY_NONEMPTY_BYTES) return true;
      const raw = buffer.subarray(0, filled).toString("utf8");
      return recordsFromLines(raw.split("\n")).some(isMessageRecord);
    } finally {
      closeSync(file);
    }
  } catch {
    return false;
  }
}

function lastSessionMeta(s: Session): SessionMetaRecord | null {
  for (let i = s.records.length - 1; i >= 0; i -= 1) {
    const rec = s.records[i];
    if (rec?.type === "session_meta") return rec;
  }
  return null;
}

function lastUserPrompt(s: Session): string | null {
  for (let i = s.records.length - 1; i >= 0; i -= 1) {
    const rec = s.records[i];
    if (!rec) continue;
    if (rec.type !== "user_message") continue;
    if ("isSidechain" in rec && rec.isSidechain === true) continue;
    const text = rec.content.trim();
    if (text.length === 0) continue;
    return text;
  }
  return null;
}
