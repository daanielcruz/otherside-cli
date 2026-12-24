import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { rewriteSession } from "@/engine/session/rewrite.ts";
import { ImportRefusedError } from "./apply.ts";
import { importedSessionMarks, readLedger, withLedgerLock, writeLedger } from "./ledger.ts";

export interface ContinuedSession {
  readonly sessionId: string;
  /** False when an earlier copy that nothing was added to is opened again. */
  readonly created: boolean;
}

export function isImportedSession(sessionId: string): boolean {
  return importedSessionMarks().has(sessionId);
}

/**
 * An imported session is never appended to: continuing it opens a native copy of
 * the conversation as it reads here, linked back to the import in its ledger. A
 * copy nothing was added to yet is reused instead of making another.
 */
export async function continueImportedSession(
  sourceId: string,
  now: number = Date.now(),
): Promise<ContinuedSession> {
  const mark = importedSessionMarks().get(sourceId);
  if (mark === undefined) throw new ImportRefusedError(`Not an imported session: ${sourceId}`);
  const directory = mark.directory;
  if (!existsSync(directory)) {
    throw new ImportRefusedError(
      `This imported session is history: ${directory} no longer exists. Choose where the project lives now in /import to continue it.`,
    );
  }
  return withLedgerLock(directory, async () => {
    const ledger = readLedger(directory);
    if (ledger === null) throw new ImportRefusedError(`Not an imported session: ${sourceId}`);
    const untouched = ledger.continuations.find(
      (continuation) =>
        continuation.sourceId === sourceId &&
        fileSize(sessionPathForCwd(directory, continuation.sessionId)) === continuation.bytes,
    );
    if (untouched !== undefined) return { sessionId: untouched.sessionId, created: false };
    const load = await loadSessionForResume(sourceId, directory);
    if (load.recordsArePartial) {
      throw new ImportRefusedError("This imported session is too large to continue in a copy yet.");
    }
    const sessionId = randomUUID();
    const copy = new Session(sessionId, directory);
    copy.storageCwd = directory;
    copy.records.push(
      {
        type: "session_meta",
        ts: new Date(now).toISOString(),
        cwd: directory,
        remoteEnabled: false,
      },
      ...load.records.map(continuationRecord),
    );
    await rewriteSession(copy);
    writeLedger({
      ...ledger,
      continuations: [
        ...ledger.continuations,
        {
          sourceId,
          sessionId,
          at: new Date(now).toISOString(),
          bytes: fileSize(sessionPathForCwd(directory, sessionId)) ?? 0,
        },
      ],
    });
    return { sessionId, created: true };
  });
}

/**
 * What a copy keeps of an imported record: the conversation and its reasoning
 * text, never a reasoning signature, and no usage: the source's spend stays on
 * the import and out of this client's totals.
 */
function continuationRecord(record: SessionRecord): SessionRecord {
  if (record.type !== "assistant_message") return record;
  const { thinkingSignature: _signature, usage: _usage, ...rest } = record;
  return rest;
}

function fileSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}
